// SPDX-License-Identifier: GPL-3.0-or-later
// 通用 ACP 驱动（m4-spec 4.2、4.3）：一个条目一个驱动；每代 Agent 进程一个智能体进程，由平台的进程管理器启动、整棵管住。
// 内置的 DeepSeek Harness 也走这里，只是多了 patch 配置、DSH_* 环境变量和 AGENTS.md（4.8）。
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { AgentCapabilities, AgentDriver, AgentRuntime, AgentSession, DriverProbe, OpenSessionInput, ProcessManager } from "@opendots/contracts";
import { dshCapabilities, unknownAcpCapabilities } from "./capabilities.ts";
import { DSH_TOOL_MAP, isDshRuntime } from "./dsh.ts";
import { AcpOpenError, describeError } from "./errors.ts";
import { AcpLevelError, planLaunch } from "./launch.ts";
import { silentAdapterLogger, type AdapterLogger } from "./logger.ts";
import { probeAcpRuntime, type ProbeSpawn, type RuntimeProbeOutcome } from "./probe.ts";
import { checkReportServer, type ReportCheck } from "./report-check.ts";
import { AcpSession } from "./session.ts";
import { capabilitiesFromInitialize } from "./capabilities.ts";

export interface AcpDriverDeps {
  processes: ProcessManager;
  runtime: AgentRuntime;
  logger?: AdapterLogger;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  // ---- 以下可选（后台和测试用） ----
  /** 检测用的临时目录的根，默认系统临时目录。 */
  tmpRoot?: string;
  /** 检测进程的环境变量（按白名单拼好的）；不给就从当前进程取最少的几项。 */
  probeEnv?: Record<string, string>;
  probeSpawn?: ProbeSpawn;
  /** 启动命令是 JS 入口时用的 node，默认当前的 node。 */
  nodePath?: string;
  /** initialize 到 session/new 的总超时，默认 120 秒。 */
  openTimeoutMs?: number;
  probeTimeoutMs?: number;
  /** 开会话前探汇报服务；默认真的连一次。 */
  checkReport?: (spec: OpenSessionInput["mcpServers"][number]) => Promise<ReportCheck>;
}

/** 删掉重建：启动目录每次都是空的（dsh 会读启动目录下的 .env，acp 验证 5.1）。 */
async function freshDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}

export function createAcpDriver(deps: AcpDriverDeps): AgentDriver & { probeOutcome(): Promise<RuntimeProbeOutcome> } {
  const logger = deps.logger ?? silentAdapterLogger;
  const timers = deps.timers ?? { setTimeout, clearTimeout };
  const openTimeoutMs = deps.openTimeoutMs ?? 120_000;
  const runtime = deps.runtime;
  const isDsh = isDshRuntime(runtime);
  /** 能力：先用已知的（dsh 的常量、条目上次检测的结果），开会话或检测后按 initialize 更新（m4-spec 6.1）。 */
  let capabilities: AgentCapabilities = runtime.status.capabilities ?? (isDsh ? dshCapabilities() : unknownAcpCapabilities());

  async function openSession(input: OpenSessionInput): Promise<AgentSession> {
    const plan = planLaunch(runtime, input, { nodePath: deps.nodePath ?? process.execPath });
    await freshDir(plan.cwd);
    if (plan.homeDir) {
      await mkdir(plan.homeDir, { recursive: true });
      for (const f of plan.removeFiles) await rm(f, { force: true });
      for (const f of plan.files) await writeFile(f.path, f.content, { encoding: "utf8", mode: 0o600 });
    }
    const child = await deps.processes.spawn({
      machine: { kind: "local" },
      owner: { kind: "agent", id: input.agentId },
      agentId: input.agentId,
      generation: input.generation,
      command: plan.command,
      args: plan.args,
      cwd: plan.cwd,
      env: plan.env,
    });
    const session = new AcpSession({
      agentId: input.agentId,
      generation: input.generation,
      child,
      logger,
      toolMap: plan.isDsh ? DSH_TOOL_MAP : null,
      timers,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = timers.setTimeout(() => reject(new AcpOpenError(`打开 ACP 会话超时（${openTimeoutMs} 毫秒）`, session.stderrText())), openTimeoutMs);
    });
    const exited = child.exited.then(() => Promise.reject(new AcpOpenError("ACP 智能体进程提前退出", session.stderrText())));
    try {
      const opening = session.open({
        input,
        isDsh: plan.isDsh,
        modeId: plan.level?.modeId ?? null,
        checkReport: deps.checkReport ?? ((s) => checkReportServer(s)),
      });
      opening.catch(() => {}); // 超时之后它还可能失败，避免未处理的拒绝
      exited.catch(() => {});
      await Promise.race([opening, timeout, exited]);
      const init = session.initializeResponse;
      if (init) capabilities = capabilitiesFromInitialize(init, runtime);
      return session;
    } catch (e) {
      // 打不开就关掉 stdin，让智能体自己退出；进程树仍由进程管理器确认结束。
      try {
        child.closeStdin();
      } catch {
        // 已经关了
      }
      const what = input.resume ? "恢复 ACP 会话失败" : "打开 ACP 会话失败";
      if (e instanceof AcpOpenError || e instanceof AcpLevelError) throw e;
      const reason = describeError(e);
      logger.warn(what, { agentId: input.agentId, runtimeId: runtime.id, error: reason });
      throw new AcpOpenError(`${what}：${reason}`, session.stderrText());
    } finally {
      if (timer !== undefined) timers.clearTimeout(timer);
    }
  }

  async function probeOutcome(): Promise<RuntimeProbeOutcome> {
    const r = await probeAcpRuntime({ ...deps, tmpRoot: deps.tmpRoot ?? tmpdir() });
    if (r.capabilities) capabilities = r.capabilities;
    return r;
  }

  return {
    kind: "acp",
    get capabilities(): AgentCapabilities {
      return capabilities;
    },
    openSession,
    probeOutcome,
    async probe(): Promise<DriverProbe> {
      const r = await probeOutcome();
      return {
        version: r.version,
        loggedIn: null,
        models: r.models,
        windowsSandbox: null,
        message: r.message,
        versionMessage: r.versionMessage,
        state: r.state,
        efforts: r.efforts,
        supportedLevels: r.supportedLevels,
        ...(r.capabilities ? { capabilities: r.capabilities } : {}),
      };
    },
  };
}
