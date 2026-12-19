// SPDX-License-Identifier: GPL-3.0-or-later
// 回放测试（m1-spec 9.4）：真的驱动和会话代码，跑在假进程上，按 test/fixtures/*.ndjson 断言收发的帧。
// 每个转录在三种分块方式下各跑一遍。不用真实时间：同步点是回放停下来等我们发帧（player.idle）或者等到某个事件。
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentSession, OpenSessionInput, OutputDelta } from "@opendots/contracts";
import { CODEX_CAPABILITIES, createCodexDriver } from "../driver.ts";
import { buildThreadStartParams } from "../config.ts";
import { RpcClosedError } from "../jsonrpc.ts";
import type { AdapterLogger } from "../logger.ts";
import { RequestNotLiveError, type CodexSession } from "../session.ts";
import { createReplay, type Chunking, type ReplayPlayer } from "./player.ts";
import { parseTranscript, serializeTranscript } from "./transcript.ts";

const THREAD = "00dc6acf-ac02-7000-8000-000000000002";
const STEER_TURN = "00dc6acf-ac03-7000-8000-000000000003";
const INT_TURN = "00dc6acf-ac09-7000-8000-000000000009";
const T2 = "00dc6acf-ac0f-7000-8000-00000000000f";
const COMPACT_TURN = "00dc6acf-ac0b-7000-8000-00000000000b";
const AG = "ag_replay";
const req = (n: number) => `req:codex:${AG}:3:${n}`;
const itm = (n: string) => `itm:codex:${AG}:${n}`;

const WS_INPUT: OpenSessionInput = {
  agentId: AG,
  generation: 3,
  cwd: "/work/ws1",
  model: "gpt-6-luna",
  reasoningEffort: "low",
  preset: "workspace_write",
  network: false,
  env: { LANG: "C.UTF-8" },
  denyRead: ["/home/u/.local/share/opendots", "/home/u/.ssh", "/home/u/.codex/auth.json"],
  developerInstructions: "完成后调用 submit_report 汇报。",
  mcpServers: [{ name: "opendots", url: "http://127.0.0.1:4777/mcp", bearerToken: "tok-gen3" }],
  resume: null,
};

const RESUME_INPUT: OpenSessionInput = {
  ...WS_INPUT,
  reasoningEffort: null,
  preset: "read_only",
  network: true,
  env: { LANG: "C.UTF-8", HTTPS_PROXY: "http://127.0.0.1:10808", NO_PROXY: "127.0.0.1,localhost" },
  resume: { nativeThreadId: THREAD },
};

type Ev<T extends AgentEvent["type"]> = Extract<AgentEvent, { type: T }>;

interface Recorder {
  events: { event: AgentEvent; seq: number }[];
  outputs: OutputDelta[];
  exits: { code: number | null; signal: string | null }[];
  warnings: string[];
  waitFor<T extends AgentEvent["type"]>(type: T, pred?: (e: Ev<T>) => boolean): Promise<Ev<T>>;
  exited: Promise<{ code: number | null; signal: string | null }>;
  of<T extends AgentEvent["type"]>(type: T): Ev<T>[];
}

/** 会话退出后还没等到的事件不会再来：立即失败，带上回放对不上的地方。 */
function record(session: AgentSession, player: ReplayPlayer, warnings: string[]): Recorder {
  const events: Recorder["events"] = [];
  const outputs: OutputDelta[] = [];
  const exits: Recorder["exits"] = [];
  const waiters: { pred: (e: AgentEvent) => boolean; resolve: (e: AgentEvent) => void; reject: (e: Error) => void }[] = [];
  session.onEvent((event, seq) => {
    events.push({ event, seq });
    for (const w of Array.from(waiters)) {
      if (!w.pred(event)) continue;
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(event);
    }
    if (event.type === "session.updated" && event.status === "exited") {
      for (const w of waiters.splice(0)) w.reject(new Error(`会话已退出，等的事件没有来\n${player.failures.join("\n")}`));
    }
  });
  session.onOutput((d) => outputs.push(d));
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    session.onExit((info) => {
      exits.push(info);
      resolve(info);
    }),
  );
  return {
    events,
    outputs,
    exits,
    warnings,
    exited,
    waitFor<T extends AgentEvent["type"]>(type: T, pred: (e: Ev<T>) => boolean = () => true): Promise<Ev<T>> {
      const p = (e: AgentEvent): boolean => e.type === type && pred(e as Ev<T>);
      const hit = events.find((x) => p(x.event));
      if (hit) return Promise.resolve(hit.event as Ev<T>);
      if (events.some((x) => x.event.type === "session.updated" && x.event.status === "exited")) {
        return Promise.reject(new Error(`会话已退出，等的事件没有来\n${player.failures.join("\n")}`));
      }
      return new Promise((resolve, reject) => waiters.push({ pred: p, resolve: (e) => resolve(e as Ev<T>), reject }));
    },
    of<T extends AgentEvent["type"]>(type: T): Ev<T>[] {
      return events.filter((x) => x.event.type === type).map((x) => x.event as Ev<T>);
    },
  };
}

function loadFixture(name: string) {
  return parseTranscript(readFileSync(new URL(`../../test/fixtures/${name}.ndjson`, import.meta.url), "utf8"));
}

const neverTimers = {
  setTimeout: (() => 0) as unknown as typeof setTimeout,
  clearTimeout: (() => {}) as unknown as typeof clearTimeout,
};

async function open(name: string, chunking: Chunking, input: OpenSessionInput = WS_INPUT) {
  const fixture = loadFixture(name);
  // 旧转录中的越界批准现在只在已有主机独占租约的完全访问会话里可用。
  // 保留原始转录，用派生的完全访问握手继续覆盖各种审批回复和退出失效。
  if (name === "approvals" || name === "exit-pending-approval") {
    input = { ...input, preset: "full_access" };
    for (const entry of fixture) {
      if (entry.type !== "expect_outbound" && entry.type !== "emit_inbound") continue;
      const frame = entry.frame as { method?: string; params?: unknown; id?: string; result?: object };
      if (entry.type === "expect_outbound" && frame.method === "thread/start") frame.params = buildThreadStartParams(input);
      if (entry.type === "emit_inbound" && frame.id === "$id:start" && frame.result) {
        Object.assign(frame.result, { approvalPolicy: "never", sandbox: { type: "dangerFullAccess" }, activePermissionProfile: null });
      }
    }
  }
  const { player, processManager } = createReplay(fixture, { chunking });
  const warnings: string[] = [];
  const logger: AdapterLogger = { warn: (m) => void warnings.push(m) };
  const driver = createCodexDriver({
    machine: { kind: "local" },
    processManager,
    codexBinary: "/opt/codex/bin/codex",
    codexHome: "/home/u/.local/share/opendots/codex-home",
    platform: "linux",
    windowsSandbox: null,
    baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/u" },
    logger,
    permissionProfileName: () => "opendots",
    timers: neverTimers,
  });
  let session: CodexSession;
  try {
    session = (await driver.openSession(input)) as CodexSession;
  } catch (e) {
    if (player.failures.length) throw new Error(player.failures.join("\n"));
    throw e;
  }
  const rec = record(session, player, warnings);
  return { player, session, rec, driver };
}

/** 序号从 1 起严格递增，没有空洞。 */
function expectSeqs(rec: Recorder): void {
  expect(rec.events.map((e) => e.seq)).toEqual(rec.events.map((_, i) => i + 1));
}

async function finish(player: ReplayPlayer): Promise<void> {
  await player.done;
  player.assertComplete();
}

describe("回放转录", () => {
  // 生成器读 spike 日志；日志不在时（比如裁剪过的检出）跳过这一项，转录本身照样回放。
  const logs = new URL("../../../../spikes/codex-app-server/logs/steer.jsonl", import.meta.url);
  it.skipIf(!existsSync(logs))("和 build.ts 生成的一致（改了生成器要重新生成）", async () => {
    const { fixtures } = await import("../../test/fixtures/build.ts");
    for (const [name, entries] of Object.entries(fixtures)) {
      const file = readFileSync(new URL(`../../test/fixtures/${name}.ndjson`, import.meta.url), "utf8");
      expect(file, name).toBe(entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      expect(serializeTranscript(parseTranscript(file)), name).toBe(file);
    }
  });
});

describe.each<Chunking>(["frame", "split", "batch"])("Codex 回放（%s）", (chunking) => {
  it("打开会话：启动参数、完整配置、沙箱核对", async () => {
    const { player, rec, session, driver } = await open("open-workspace", chunking);
    await finish(player);
    expect(driver.capabilities).toEqual({ ...CODEX_CAPABILITIES, execution: { ...CODEX_CAPABILITIES.execution, hostWorkspaceWrite: false } });
    expect(player.spawned).toEqual([
      {
        machine: { kind: "local" },
        owner: { kind: "agent", id: AG },
        agentId: AG,
        generation: 3,
        command: "/opt/codex/bin/codex",
        args: ["app-server"],
        cwd: "/work/ws1",
        env: { PATH: "/usr/bin:/bin", HOME: "/home/u", CODEX_HOME: "/home/u/.local/share/opendots/codex-home" },
      },
    ]);
    expect(session.nativeThreadId).toBe(THREAD);
    expect(rec.events).toEqual([
      {
        seq: 1,
        event: {
          type: "session.updated",
          status: "ready",
          nativeThreadId: THREAD,
          model: "gpt-6-luna",
          sandbox: {
            policy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
            permissionProfile: "opendots",
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
          },
          sandboxMatches: true,
          message: "沙箱和预期一致",
        },
      },
    ]);
  });

  it("沙箱被降级时 sandboxMatches 为 false", async () => {
    const { player, rec } = await open("open-sandbox-mismatch", chunking);
    await finish(player);
    const s = rec.of("session.updated")[0];
    expect(s?.sandboxMatches).toBe(false);
    expect(s?.message).toContain("沙箱是 readOnly，预期 workspaceWrite");
    expect(s?.message).toContain("权限配置是 null，预期 opendots");
  });

  it("恢复会话：重发完整配置，之后的用量推送照常翻译", async () => {
    const { player, rec } = await open("resume-read-only", chunking, RESUME_INPUT);
    await finish(player);
    expect(rec.events.map((e) => e.event)).toEqual([
      {
        type: "session.updated",
        status: "ready",
        nativeThreadId: THREAD,
        model: "gpt-6-luna",
        sandbox: { policy: { type: "readOnly", networkAccess: true }, permissionProfile: "opendots", approvalPolicy: "never", approvalsReviewer: "user" },
        sandboxMatches: true,
        message: "沙箱和预期一致",
      },
      { type: "usage.updated", contextTokens: 15675, isEstimate: false, totalTokens: 72692, window: 258400, costUsd: null },
    ]);
    expectSeqs(rec);
  });

  it("一轮正常结束：命令、文件改动、回复、用量、额度，然后关闭", async () => {
    const { player, rec, session } = await open("turn-normal", chunking);
    await player.idle();
    await session.startTurn({ turnId: "trn_1", text: "Run exactly `sleep 20 && echo done` in the shell, then reply with only its output." });
    const terminal = await rec.waitFor("turn.terminal");
    expect(terminal).toEqual({ type: "turn.terminal", turnId: "trn_1", nativeTurnId: STEER_TURN, status: "completed", failure: null });
    await session.close();
    expect(await rec.exited).toEqual({ code: 0, signal: null });
    await finish(player);

    const kinds = rec.events.map(({ event: e }) =>
      e.type === "item.updated" ? `item:${e.item.type}:${e.item.status}` : e.type === "session.updated" ? `session:${e.status}` : e.type,
    );
    expect(kinds).toEqual([
      "session:ready",
      "turn.updated",
      "item:user_message:in_progress",
      "item:user_message:completed",
      "item:command:in_progress",
      "item:command:completed",
      "item:file_change:in_progress",
      "item:file_change:completed",
      "item:assistant_message:in_progress",
      "item:assistant_message:completed",
      "usage.updated",
      "account.updated",
      "turn.terminal",
      "session:exited",
    ]);
    expectSeqs(rec);
    expect(rec.of("turn.updated")).toEqual([{ type: "turn.updated", turnId: "trn_1", status: "running", nativeTurnId: STEER_TURN }]);
    // 所有条目都算在这一轮上
    expect(rec.of("item.updated").every((e) => e.turnId === "trn_1")).toBe(true);
    const items = rec.of("item.updated").map((e) => e.item);
    expect(items[3]).toEqual({
      id: itm("exec-0000f17e-0000-4000-8000-000000000142"),
      nativeId: "exec-0000f17e-0000-4000-8000-000000000142",
      type: "command",
      status: "completed",
      text: null,
      command: "/bin/bash -lc 'sleep 20 && echo done'",
      cwd: "/work/ws1",
      exitCode: 0,
      output: "done\n",
      files: null,
      requestId: null,
    });
    expect(items[2]?.output).toBeNull();
    expect(items[5]?.files).toEqual([
      { path: "/work/ws1/src/a.ts", kind: "update", added: 2, removed: 1 },
      { path: "/work/ws1/NOTES.md", kind: "add", added: 2, removed: 0 },
      { path: "/work/ws1/old.txt", kind: "delete", added: 0, removed: 1 },
    ]);
    expect(items[7]?.text).toBe("done");
    expect(rec.of("usage.updated")).toEqual([{ type: "usage.updated", contextTokens: 14342, isEstimate: false, totalTokens: 57017, window: 258400, costUsd: null }]);
    expect(rec.of("account.updated")[0]).toMatchObject({ usedPercent: 42, resetsAt: "2027-01-15T08:00:00.000Z", reached: false });
    expect(rec.of("limit.reached")).toEqual([]);
    expect(rec.outputs).toEqual([
      { itemId: itm("exec-0000f17e-0000-4000-8000-000000000142"), kind: "command_output", chunk: "done\n" },
      { itemId: itm("msg_9dc3a78e208d09b7323e91fd34cc966206d047c3325ed2bd6a"), kind: "assistant_text", chunk: "done" },
    ]);
    expect(rec.exits).toHaveLength(1);
  });

  it("插话：两次成功、和轮次结束撞上、结束后本地判定", async () => {
    const { player, rec, session } = await open("steer", chunking);
    await player.idle();
    await session.startTurn({ turnId: "trn_1", text: "Run exactly `sleep 20 && echo done` in the shell, then reply with only its output." });
    await player.idle();
    expect(await session.steer({ turnId: "trn_1", text: "Also end your reply with the word BANANA." })).toBe("steered");
    expect(await session.steer({ turnId: "trn_1", text: "Also end your reply with the word CHERRY." })).toBe("steered");
    expect(await session.steer({ turnId: "trn_1", text: "late" })).toBe("no_active_turn");
    await rec.waitFor("turn.terminal");
    expect(await session.steer({ turnId: "trn_1", text: "after" })).toBe("no_active_turn");
    await finish(player);
    // 插话的消息作为 user_message 条目出现在同一轮里
    const users = rec.of("item.updated").filter((e) => e.item.type === "user_message");
    expect(users.map((e) => [e.turnId, e.item.text])).toEqual([
      ["trn_1", "Also end your reply with the word BANANA."],
      ["trn_1", "Also end your reply with the word BANANA."],
    ]);
    expectSeqs(rec);
  });

  it("插话：Codex 说进行中的已经是另一轮", async () => {
    const { player, session } = await open("steer-mismatch", chunking);
    await player.idle();
    await session.startTurn({ turnId: "trn_1", text: "first" });
    await player.idle();
    expect(await session.steer({ turnId: "trn_1", text: "more" })).toBe("no_active_turn");
    await finish(player);
  });

  it("中断：轮次先结束，命令后来才完成", async () => {
    const { player, rec, session } = await open("interrupt", chunking);
    await player.idle();
    await session.startTurn({ turnId: "trn_1", text: "Run exactly `sleep 20 && echo done` in the shell, then reply with only its output." });
    await player.idle();
    await session.interrupt({ turnId: "trn_1" });
    await finish(player);
    const terminal = rec.of("turn.terminal");
    expect(terminal).toEqual([{ type: "turn.terminal", turnId: "trn_1", nativeTurnId: INT_TURN, status: "interrupted", failure: null }]);
    const last = rec.events.at(-1)?.event;
    expect(last?.type).toBe("item.updated");
    if (last?.type === "item.updated") {
      expect(last.turnId).toBe("trn_1");
      expect(last.item).toMatchObject({ type: "command", status: "completed", output: "done\n", exitCode: 0 });
    }
    // 结束之后再中断什么也不发
    await session.interrupt({ turnId: "trn_1" });
    player.assertComplete();
    expectSeqs(rec);
  });

  it("审批和提问：各种回复的格式", async () => {
    const { player, rec, session } = await open("approvals", chunking);
    await player.idle();
    await session.startTurn({ turnId: "trn_2", text: "装依赖并改文件" });
    const pending = (n: number) => rec.waitFor("request.updated", (e) => e.request.id === req(n) && e.request.status === "pending");

    const cmd = await pending(0);
    expect(cmd.turnId).toBe("trn_2");
    expect(cmd.request).toMatchObject({
      kind: "agent_approval",
      nativeMethod: "item/commandExecution/requestApproval",
      title: "运行命令",
      body: "命令：npm install\n目录：/work/ws1\n原因：需要联网安装依赖",
      hasFullText: true,
      isBlocking: true,
      itemNativeId: "call_cmd_1",
      grantsNetwork: false,
    });
    expect(cmd.request.options.map((o) => o.id)).toEqual(["accept", "acceptForSession", "decline", "cancel"]);
    // 不合格式的回复被拒绝，请求保持等待
    await expect(session.respond({ requestId: req(0), response: { kind: "answer", text: "好" } })).rejects.toThrow("审批要选一个选项");
    await session.respond({ requestId: req(0), response: { kind: "decision", optionId: "accept" } });
    await expect(session.respond({ requestId: req(0), response: { kind: "decision", optionId: "accept" } })).rejects.toBeInstanceOf(RequestNotLiveError);

    const file = await pending(1);
    expect(file.request.body).toBe("文件：\n  update /work/ws1/src/a.ts\n  add /work/ws1/NOTES.md\n  delete /work/ws1/old.txt");
    await session.respond({ requestId: req(1), response: { kind: "decision", optionId: "decline" } });

    const perm = await pending(2);
    expect(perm.request.grantsNetwork).toBe(true);
    expect(perm.request.options.map((o) => o.id)).toEqual(["grant", "decline"]);
    await session.respond({ requestId: req(2), response: { kind: "decision", optionId: "grant" } });

    const q = await pending(3);
    expect(q.request).toMatchObject({
      kind: "agent_question",
      title: "包管理器",
      hasFullText: true,
      isBlocking: true,
      options: [
        { id: "opt:0", label: "npm" },
        { id: "opt:1", label: "pnpm" },
      ],
    });
    await session.respond({ requestId: req(3), response: { kind: "answer", text: "pnpm" } });

    const mcp = await pending(4);
    expect(mcp.request.title).toBe("MCP 工具调用：linear");
    await session.respond({ requestId: req(4), response: { kind: "decision", optionId: "accept" } });

    const legacy = await pending(5);
    expect(legacy.turnId).toBe("trn_2"); // 旧版请求没有轮次编号，算在活动的轮次上
    expect(legacy.request.body).toBe("命令：rm -rf build\n目录：/work/ws1");
    await session.respond({ requestId: req(5), response: { kind: "decision", optionId: "denied" } });

    const patch = await pending(6);
    expect(patch.request.body).toBe("文件：\n  add /work/ws1/b.ts");
    await session.respond({ requestId: req(6), response: { kind: "decision", optionId: "approved" } });

    await rec.waitFor("turn.terminal");
    await finish(player);
    const statuses = rec.of("request.updated").map((e) => `${e.request.id.split(":").pop()}:${e.request.status}`);
    expect(statuses).toEqual(["0:pending", "0:resolved", "1:pending", "1:resolved", "2:pending", "2:resolved", "3:pending", "3:resolved", "4:pending", "4:resolved", "5:pending", "5:resolved", "6:pending", "6:resolved"]);
    const declined = rec.of("item.updated").find((e) => e.item.type === "file_change" && e.item.status === "declined");
    expect(declined).toBeDefined();
    expectSeqs(rec);
  });

  it("不认识和不支持的服务端请求立即回错误，这一轮照常结束", async () => {
    const { player, rec, session } = await open("unknown-requests", chunking);
    await player.idle();
    await session.startTurn({ turnId: "trn_2", text: "随便做点什么" });
    const terminal = await rec.waitFor("turn.terminal");
    expect(terminal.status).toBe("completed");
    await finish(player);
    expect(rec.of("request.updated")).toEqual([]);
    const notices = rec.of("item.updated").filter((e) => e.item.type === "notice");
    expect(notices.map((e) => e.item.text)).toEqual([
      "Codex 请求调用动态工具，OpenDots 没有注册，已返回错误",
      "Codex 要求刷新登录令牌。OpenDots 不代管登录，请在终端里重新登录 Codex（codex login）",
      "已拒绝 MCP 服务 linear 的交互请求（form）：Pick a project",
      "Codex 发来不认识的请求 item/brandNew/request，已返回错误",
    ]);
    expect(notices.map((e) => e.item.nativeId)).toEqual(["od-notice-g3-1", "od-notice-g3-2", "od-notice-g3-3", "od-notice-g3-4"]);
    expect(notices.every((e) => e.turnId === "trn_2")).toBe(true);
    expect(rec.warnings).toEqual(["Codex 发来不认识的服务端请求 item/brandNew/request"]);
  });

  it("额度用完：重试说明、错误条目、受限只报一次、轮次失败", async () => {
    const { player, rec, session } = await open("usage-limit", chunking);
    await player.idle();
    await session.startTurn({ turnId: "trn_2", text: "继续" });
    const terminal = await rec.waitFor("turn.terminal");
    await finish(player);
    expect(terminal).toEqual({
      type: "turn.terminal",
      turnId: "trn_2",
      nativeTurnId: T2,
      status: "failed",
      failure: { kind: "usage_limit", message: "You've hit your usage limit. Try again later." },
    });
    const items = rec.of("item.updated").map((e) => e.item);
    expect(items.map((i) => [i.type, i.status, i.text])).toEqual([
      ["notice", "completed", "Reconnecting... 1/5"],
      ["error", "failed", "You've hit your usage limit. Try again later."],
    ]);
    expect(rec.of("account.updated").map((e) => e.reached)).toEqual([false, true, true]);
    expect(rec.of("limit.reached")).toEqual([{ type: "limit.reached", resetsAt: "2027-01-15T08:00:00.000Z", message: "Codex 额度已达上限（rate_limit_reached）" }]);
    expectSeqs(rec);
  });

  it("进程带着等待中的审批退出：请求失效、会话退出、之后的调用失败", async () => {
    const { player, rec, session } = await open("exit-pending-approval", chunking);
    await player.idle();
    await session.startTurn({ turnId: "trn_2", text: "跑测试" });
    expect(await rec.exited).toEqual({ code: 1, signal: null });
    await finish(player);
    const tail = rec.events.slice(-3).map((e) => e.event);
    expect(tail.map((e) => (e.type === "request.updated" ? `${e.request.kind}:${e.request.status}` : e.type))).toEqual([
      "agent_approval:expired",
      "agent_question:expired",
      "session.updated",
    ]);
    const q = tail[1];
    if (q?.type === "request.updated") {
      expect(q.request.hasFullText).toBe(true);
      expect(q.request.isBlocking).toBe(false);
      expect(q.turnId).toBe("trn_2");
    }
    expect(tail[2]).toMatchObject({ type: "session.updated", status: "exited", nativeThreadId: THREAD, model: "gpt-6-luna" });
    await expect(session.respond({ requestId: req(0), response: { kind: "decision", optionId: "accept" } })).rejects.toBeInstanceOf(RequestNotLiveError);
    await expect(session.startTurn({ turnId: "trn_3", text: "again" })).rejects.toBeInstanceOf(RpcClosedError);
    await expect(session.steer({ turnId: "trn_2", text: "hi" })).rejects.toBeInstanceOf(RpcClosedError);
    await session.close(); // 已经退出，什么也不做
    // 退出之后注册的监听器立即收到一次
    const late: unknown[] = [];
    session.onExit((i) => late.push(i));
    expect(late).toEqual([{ code: 1, signal: null }]);
    expect(rec.exits).toHaveLength(1);
    // 退出之后的调用不再写 stdin
    expect(player.outbound.map((f) => (f as { method?: string }).method)).toEqual(["initialize", "initialized", "thread/start", "turn/start"]);
    expectSeqs(rec);
  });

  it("压缩：不对应轮次，插话被拒绝，用量是估计值", async () => {
    const { player, rec, session } = await open("compaction", chunking);
    await player.idle();
    await session.compact();
    await player.idle();
    expect(await session.steer({ turnId: "trn_none", text: "hi" })).toBe("not_steerable");
    await finish(player);
    expect(rec.of("turn.updated")).toEqual([]);
    expect(rec.of("turn.terminal")).toEqual([]);
    const items = rec.of("item.updated");
    expect(items.map((e) => [e.turnId, e.item.type, e.item.status])).toEqual([
      [null, "compaction", "in_progress"],
      [null, "compaction", "completed"],
    ]);
    expect(rec.of("usage.updated")).toEqual([{ type: "usage.updated", contextTokens: 18577, isEstimate: true, totalTokens: 57017, window: 258400, costUsd: null }]);
    expect(player.outbound.at(-1)).toMatchObject({ method: "turn/steer", params: { expectedTurnId: COMPACT_TURN } });
  });
});
