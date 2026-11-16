// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 会话的管理（4.2、4.4、4.9）：执行 agent.* 动作，把适配器的事件转成 agent.event.ingest 命令。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ids,
  type AgentDriver,
  type AgentEvent,
  type AgentPreset,
  type AgentSession,
  type ManagedChild,
  type ProcessManager,
  type SpawnSpec,
  type TerminateReason,
} from "@opendots/contracts";
import type { Logger } from "../runtime/basics.ts";
import { ensureDir } from "../runtime/tmp.ts";
import { EffectFatalError, type ActivityTracker, type Clock, type CommandSink, type EffectHandlers, type OutputFeed, type Paths, type ReadStore } from "../types.ts";

/**
 * 平台附加的开发者指令（4.7）。不用 baseInstructions，那会替换 Codex 内置的整段指令。
 * 不预设有 Dot（m2-spec 6.3）：你直接建的 Agent 也用这一份；它开线程时下发、恢复会话时重发（D-162），
 * 按归属切换的话交接前后就不一致了。M1 留下的 Agent 恢复会话时照样换成这一份。
 */
export const DEVELOPER_INSTRUCTIONS = [
  "你在 OpenDots 平台里工作，任务由安排你工作的人（Dot 或用户）交给你。",
  "每一轮工作结束前，必须调用 MCP 服务 opendots 的工具 submit_report 交回汇报：状态（done / partial / blocked / failed）、做了什么、改动在哪里、遗留问题、需要别人决定的事。",
  "不要自己执行 git commit、git merge、git push：平台会在每一轮结束后替你做检查点提交，合并也由平台做。",
  "只改和任务有关的文件。遇到需要别人决定的问题，可以提问，或者写进汇报的“需要别人决定的事”。",
].join("\n");

/** 超过这个长度的命令输出存成文件，事件里只留最后一部分（D-145）。 */
const OUTPUT_INLINE_LIMIT = 8 * 1024;

interface Live {
  generation: number;
  session: AgentSession;
  processId: string | null;
  sandboxMismatch: string | null;
}

export interface McpTokens {
  url(): string;
  issueToken(agentId: string, generation: number): string;
  revokeAgent(agentId: string): void;
}

export interface SupervisorDeps {
  driver: AgentDriver;
  store: ReadStore;
  sink: CommandSink;
  clock: Clock;
  paths: Paths;
  output: OutputFeed;
  activity: ActivityTracker;
  mcp: McpTokens;
  processes: Pick<ProcessManager, "terminate">;
  /** 拒绝读取的路径（D-134、D-162）。 */
  denyRead: () => string[];
  /** Agent 执行命令时补上的变量：Windows 的系统变量每个都有，代理变量只给联网的（4.4、D-162、D-167）。 */
  agentEnv: (network: boolean) => Record<string, string>;
  /** 这个 Agent 的私有临时目录（D-170），不给或返回 null 就不用。打开会话前建好。 */
  agentTmpDir?: (agentId: string, preset: AgentPreset) => string | null;
  /** 另存成文件的长输出存盘前脱敏（D-134 第 4 点）。 */
  redactText?: (text: string) => string;
  headCommit: (cwd: string) => Promise<string | null>;
  logger?: Logger;
}

/**
 * 包一层进程管理器，记下每个 Agent 每一代的 app-server 进程编号（适配器的会话接口里没有它）。
 * 构造适配器时传这个包装过的进程管理器。
 */
export class SpawnRecorder implements ProcessManager {
  private readonly inner: ProcessManager;
  private readonly last = new Map<string, string>();

  constructor(inner: ProcessManager) {
    this.inner = inner;
  }

  async spawn(spec: SpawnSpec): Promise<ManagedChild> {
    const child = await this.inner.spawn(spec);
    if (spec.owner.kind === "agent") this.last.set(`${spec.owner.id}:${spec.generation}`, child.processId);
    return child;
  }

  terminate(processId: string, reason: TerminateReason): Promise<void> {
    return this.inner.terminate(processId, reason);
  }

  take(agentId: string, generation: number): string | null {
    const k = `${agentId}:${generation}`;
    const id = this.last.get(k) ?? null;
    this.last.delete(k);
    return id;
  }
}

export class AgentSupervisor {
  private readonly deps: SupervisorDeps;
  private readonly recorder: SpawnRecorder;
  private readonly live = new Map<string, Live>();

  constructor(deps: SupervisorDeps, recorder: SpawnRecorder) {
    this.deps = deps;
    this.recorder = recorder;
  }

  isLive(agentId: string): boolean {
    return this.live.has(agentId);
  }

  /** 停止、归档时：忘掉会话，作废这个 Agent 的 MCP 令牌（进程由 process.terminate 结束）。 */
  forget(agentId: string): void {
    this.live.delete(agentId);
    this.deps.mcp.revokeAgent(agentId);
  }

  /** 停止时先中断进行中的轮次：只发出去，不等它结束（4.5 第 2 步）。 */
  interruptNoWait(agentId: string, turnId: string): void {
    const l = this.live.get(agentId);
    if (!l) return;
    void l.session.interrupt({ turnId }).catch(() => {});
  }

  /**
   * process.terminate 之前：结束的是这个 Agent 的全部进程（processId 为空），或者正好是现在这个会话的进程时，忘掉会话。
   * 结束的是旧一代留下的进程时，不动现在的会话。
   */
  forgetIf(agentId: string, processId: string | null): void {
    const l = this.live.get(agentId);
    if (!l) {
      if (processId === null) this.deps.mcp.revokeAgent(agentId);
      return;
    }
    if (processId === null || processId === l.processId) {
      this.forget(agentId);
      void l.session.close().catch(() => {});
    }
  }

  private agentAndCwd(agentId: string) {
    const a = this.deps.store.get("agents", agentId);
    if (!a) throw new EffectFatalError("other", `Agent ${agentId} 不存在`);
    const ws = this.deps.store.get("workspaces", a.workspaceId);
    if (!ws || ws.path.startsWith("pending:")) throw new EffectFatalError("other", "工作区还没建好");
    return { a, cwd: ws.path };
  }

  private async open(agentId: string, generation: number, resume: string | null): Promise<Live> {
    const { a, cwd } = this.agentAndCwd(agentId);
    const old = this.live.get(agentId);
    if (old && old.generation !== generation) {
      // 换代：旧会话不再接收事件。
      this.live.delete(agentId);
      await old.session.close().catch(() => {});
      if (old.processId) await this.deps.processes.terminate(old.processId, "stop").catch(() => {});
    } else if (old) {
      return old;
    }
    const tmpDir = this.deps.agentTmpDir?.(agentId, a.preset) ?? null;
    if (tmpDir) await ensureDir(tmpDir);
    const token = this.deps.mcp.issueToken(agentId, generation);
    let session: AgentSession;
    try {
      session = await this.deps.driver.openSession({
        agentId,
        generation,
        cwd,
        model: a.model,
        reasoningEffort: a.reasoningEffort,
        preset: a.preset,
        network: a.network,
        env: this.deps.agentEnv(a.network),
        denyRead: this.deps.denyRead(),
        tmpDir,
        developerInstructions: DEVELOPER_INSTRUCTIONS,
        mcpServers: [{ name: "opendots", url: this.deps.mcp.url(), bearerToken: token }],
        resume: resume ? { nativeThreadId: resume } : null,
      });
    } catch (e) {
      const pid = this.recorder.take(agentId, generation);
      if (pid) await this.deps.processes.terminate(pid, "stop").catch(() => {});
      throw e;
    }
    const entry: Live = { generation, session, processId: this.recorder.take(agentId, generation), sandboxMismatch: null };
    this.live.set(agentId, entry);
    session.onEvent((ev, seq) => {
      if (ev.type === "session.updated" && ev.sandboxMatches === false) entry.sandboxMismatch = ev.message ?? "沙箱和预期不一致";
      void this.forward(agentId, generation, ev, seq);
    });
    session.onOutput((delta) => {
      this.deps.activity.touch(agentId, this.deps.clock.nowMs());
      this.deps.output.publishOutput({ agentId, itemId: delta.itemId, chunk: delta.chunk, stream: delta.kind });
    });
    session.onExit(() => {
      const cur = this.live.get(agentId);
      if (cur && cur.generation === generation) this.live.delete(agentId);
    });
    if (entry.sandboxMismatch) throw new EffectFatalError("config_mismatch", entry.sandboxMismatch);
    return entry;
  }

  /** 适配器事件 → agent.event.ingest（命令编号带代次和序号，重复提交会去重，5.2）。 */
  private async forward(agentId: string, generation: number, ev: AgentEvent, seq: number): Promise<void> {
    this.deps.activity.touch(agentId, this.deps.clock.nowMs());
    let event = ev;
    if (ev.type === "item.updated" && ev.item.output && ev.item.output.length > OUTPUT_INLINE_LIMIT) {
      event = { ...ev, item: { ...ev.item, ...(await this.spillOutput(agentId, ev.item.id, ev.item.output)) } };
    }
    const now = this.deps.clock.now();
    const outcome = await this.deps.sink.submit({
      commandId: ids.ingest(agentId, generation, seq),
      actor: "adapter",
      issuedAt: now,
      body: { type: "agent.event.ingest", payload: { agentId, generation, seq, at: now, event } },
    });
    if (outcome.status === "rejected") this.deps.logger?.warn(`事件入库被拒绝：${agentId} #${seq} ${ev.type}：${outcome.message}`);
  }

  private async spillOutput(agentId: string, itemId: string, output: string): Promise<{ output: string; outputFile: string }> {
    const dir = join(this.deps.paths.outputsDir, agentId.replace(/[^\w.-]/g, "_"));
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${itemId.replace(/[^\w.-]/g, "_")}.log`);
    const clean = this.deps.redactText ? this.deps.redactText(output) : output;
    await writeFile(file, clean, "utf8");
    return { output: clean.slice(-OUTPUT_INLINE_LIMIT), outputFile: file };
  }

  private need(agentId: string): Live {
    const l = this.live.get(agentId);
    if (!l) throw new EffectFatalError("no_session", "Agent 进程不在");
    return l;
  }

  private async headOf(agentId: string): Promise<string | null> {
    const { cwd } = this.agentAndCwd(agentId);
    return this.deps.headCommit(cwd).catch(() => null);
  }

  /** agent.* 动作的执行（5.5）。 */
  handlers(): Pick<
    EffectHandlers,
    "agent.start" | "agent.ensure_session" | "agent.send" | "agent.steer" | "agent.interrupt" | "agent.respond" | "agent.followup_report" | "agent.close_idle"
  > {
    return {
      "agent.start": async (e) => {
        const p = e.body.payload;
        const headCommit = await this.headOf(p.agentId);
        const l = await this.open(p.agentId, p.generation, null);
        await l.session.startTurn({ turnId: p.turnId, text: p.text });
        return { nativeThreadId: l.session.nativeThreadId, processId: l.processId ?? "", headCommit };
      },
      "agent.ensure_session": async (e) => {
        const p = e.body.payload;
        const a = this.deps.store.get("agents", p.agentId);
        if (!a?.nativeThreadId) throw new EffectFatalError("no_session", "没有可以恢复的原生线程");
        const l = await this.open(p.agentId, p.generation, a.nativeThreadId);
        if (p.turn) await l.session.startTurn({ turnId: p.turn.turnId, text: p.turn.text });
        return { nativeThreadId: l.session.nativeThreadId, processId: l.processId ?? "" };
      },
      "agent.send": async (e) => {
        await this.need(e.body.payload.agentId).session.startTurn({ turnId: e.body.payload.turnId, text: e.body.payload.text });
        return {};
      },
      "agent.followup_report": async (e) => {
        await this.need(e.body.payload.agentId).session.startTurn({ turnId: e.body.payload.turnId, text: e.body.payload.text });
        return {};
      },
      "agent.steer": async (e) => {
        const p = e.body.payload;
        const l = this.live.get(p.agentId);
        if (!l) return { steerResult: "no_active_turn" as const, outboxIds: p.outboxIds };
        const steerResult = await l.session.steer({ turnId: p.turnId, text: p.text });
        return { steerResult, outboxIds: p.outboxIds };
      },
      "agent.interrupt": async (e) => {
        const l = this.live.get(e.body.payload.agentId);
        if (l) await l.session.interrupt({ turnId: e.body.payload.turnId });
        return {};
      },
      "agent.respond": async (e) => {
        const p = e.body.payload;
        await this.need(p.agentId).session.respond({ requestId: p.requestId, response: p.response });
        return {};
      },
      "agent.close_idle": async (e) => {
        const p = e.body.payload;
        const l = this.live.get(p.agentId);
        if (!l || l.generation !== p.generation) return {};
        this.live.delete(p.agentId);
        this.deps.mcp.revokeAgent(p.agentId);
        await l.session.close().catch(() => {});
        if (l.processId) await this.deps.processes.terminate(l.processId, "idle_close");
        return {};
      },
    };
  }
}
