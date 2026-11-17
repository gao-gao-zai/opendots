// SPDX-License-Identifier: GPL-3.0-or-later
// 假的 Claude runner：真的 adapter-claude 接它，子进程经进程管理器真的起、真的退出。
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeOpenError, InvalidResponseError, RequestNotLiveError } from "@opendots/adapter-claude";
import { AgentRuntime, type AgentEvent, type AgentSession, type ManagedChild, type OpenSessionInput, type OutputDelta, type ProcessManager } from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAKE_CLAUDE_RUNNER_ENTRY, FAKE_CLAUDE_SDK_ENTRY, FakeClaudeRunner, type FakeClaudeSession } from "./fake-claude-runner.ts";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-fake-claude-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 一个最小的真进程管理器：真的起子进程，terminate 杀掉并等它退出。 */
function realProcesses(): ProcessManager & { kids: Map<string, { child: ChildProcess; exited: ManagedChild["exited"] }> } {
  const kids = new Map<string, { child: ChildProcess; exited: ManagedChild["exited"] }>();
  let n = 0;
  return {
    kids,
    spawn(spec) {
      const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: "pipe" });
      const processId = `prc_${++n}`;
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) => child.on("exit", (code, signal) => r({ code, signal })));
      kids.set(processId, { child, exited });
      return Promise.resolve({
        processId,
        pid: child.pid ?? 0,
        write: (d) => void child.stdin?.write(d),
        closeStdin: () => void child.stdin?.end(),
        onStdout: (l) => void child.stdout?.on("data", (b: Buffer) => l(b.toString("utf8"))),
        onStderr: (l) => void child.stderr?.on("data", (b: Buffer) => l(b.toString("utf8"))),
        exited,
      });
    },
    async terminate(processId) {
      const k = kids.get(processId);
      if (!k) return;
      k.child.kill("SIGKILL");
      await k.exited;
    },
  };
}

function runtime(auth: "api_key" | "subscription" = "api_key"): AgentRuntime {
  return AgentRuntime.parse({
    id: "rt:claude",
    kind: "claude",
    name: "claude",
    source: "builtin",
    enabled: true,
    accountId: "acc:claude",
    claude: { auth, configDir: auth === "subscription" ? path.join(dir, "cfg") : null, executable: null },
    status: { state: "unknown" },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  });
}

function input(over: Partial<OpenSessionInput> = {}): OpenSessionInput {
  return {
    agentId: "agt_1",
    generation: 1,
    cwd: dir,
    model: "sonnet",
    reasoningEffort: null,
    preset: "ask",
    network: false,
    env: { PATH: "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8" },
    denyRead: [],
    tmpDir: null,
    developerInstructions: "DEV",
    mcpServers: [],
    resume: null,
    sessionId: "aaaaaaaa-1111-4111-8111-000000000001",
    runtimeId: "rt:claude",
    stateDir: path.join(dir, "agents", "abc"),
    modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
    ...over,
  };
}

/** 收事件；等某个事件到达（不轮询、不睡）。 */
function watch(s: AgentSession) {
  const events: AgentEvent[] = [];
  const output: OutputDelta[] = [];
  const waiters: { pred: (e: AgentEvent) => boolean; resolve: (e: AgentEvent) => void }[] = [];
  s.onEvent((e) => {
    events.push(e);
    for (const w of [...waiters]) {
      if (!w.pred(e)) continue;
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(e);
    }
  });
  s.onOutput((d) => output.push(d));
  const exit = new Promise<{ code: number | null; signal: string | null }>((r) => s.onExit(r));
  return {
    events,
    output,
    exit,
    until(pred: (e: AgentEvent) => boolean): Promise<AgentEvent> {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => waiters.push({ pred, resolve }));
    },
  };
}

const terminal = (e: AgentEvent) => e.type === "turn.terminal";

describe("FakeClaudeRunner", () => {
  it("检测走真的 probeClaudeRuntime，不起会话进程", async () => {
    const fake = new FakeClaudeRunner();
    const pm = realProcesses();
    const d = fake.factory()(pm, runtime());
    const p = await d.probe();
    expect(p).toMatchObject({ version: "2.1.326 (SDK 0.3.326)", loggedIn: true, models: ["default", "sonnet"], versionMessage: null });
    const sub = await fake.probeClaudeRuntime({ processes: pm, runtime: runtime("subscription") });
    expect(sub.state).toBe("ready");
    expect(fake.probes).toEqual([
      { configDir: null, auth: "api_key", env: expect.any(Object) as unknown },
      { configDir: path.join(dir, "cfg"), auth: "subscription", env: expect.any(Object) as unknown },
    ]);
    expect(pm.kids.size).toBe(0);

    const bad = new FakeClaudeRunner({ probe: () => ({ authenticated: false, message: "没有登录" }) });
    expect((await bad.probeClaudeRuntime({ processes: pm, runtime: runtime("subscription") })).state).toBe("needs_auth");
  });

  it("一轮：脚本发回复和用量；真进程经进程管理器起，terminate 结束", async () => {
    const fake = new FakeClaudeRunner({
      script: (s, t) => {
        s.message(`回：${t.text}`);
        s.command("ls", "completed", "a\n");
        s.usage({ costUsd: 0.5 });
        s.endTurn();
      },
    });
    const pm = realProcesses();
    const session = await fake.factory()(pm, runtime()).openSession(input());
    const w = watch(session);
    const fs1 = await fake.waitSession("agt_1");
    expect(fake.spawns[0]?.args).toEqual([FAKE_CLAUDE_RUNNER_ENTRY, "--sdk", FAKE_CLAUDE_SDK_ENTRY]);
    expect(fs1.params).toMatchObject({ auth: "api_key", modelApi: { token: "tok-proxy" }, stateDir: path.join(dir, "agents", "abc"), configDir: path.join(dir, "agents", "abc", "claude") });
    expect(session.nativeThreadId).toBe("aaaaaaaa-1111-4111-8111-000000000001");

    await session.startTurn({ turnId: "trn_1", text: "你好" });
    const end = await w.until(terminal);
    await fake.idle();
    expect(end).toMatchObject({ type: "turn.terminal", turnId: "trn_1", status: "completed", failure: null });
    const items = w.events.flatMap((e) => (e.type === "item.updated" && e.item.status === "completed" ? [e.item] : []));
    expect(items.map((i) => [i.type, i.text ?? i.command])).toEqual([
      ["user_message", "你好"],
      ["assistant_message", "回：你好"],
      ["command", "ls"],
    ]);
    expect(items[1]?.id).toBe("itm:claude:agt_1:msg_1:0");
    expect(w.output).toEqual([{ itemId: "itm:claude:agt_1:msg_1:0", kind: "assistant_text", chunk: "回：你好" }]);
    expect(w.events.find((e) => e.type === "usage.updated")).toMatchObject({ costUsd: 0.5 });
    expect(await session.steer({ turnId: "trn_1", text: "晚了" })).toBe("no_active_turn");

    await session.close();
    const [id] = [...pm.kids.keys()];
    await pm.terminate(id!, "stop");
    expect(await w.exit).toEqual({ code: null, signal: "SIGKILL" });
    expect(fake.errors).toEqual([]);
  });

  it("审批、提问、插话、中断、压缩；runner 意外退出 → 退出码 1", async () => {
    const fake = new FakeClaudeRunner();
    const session = await fake.factory()(realProcesses(), runtime()).openSession(input());
    const w = watch(session);
    const s: FakeClaudeSession = await fake.waitSession("agt_1");

    await session.startTurn({ turnId: "trn_1", text: "干活" });
    const ap = s.approval({ title: "运行 rm", allowSession: true });
    await w.until((e) => e.type === "request.updated" && e.request.status === "pending");
    await expect(session.respond({ requestId: ap.id, response: { kind: "decision", optionId: "nope" } })).rejects.toBeInstanceOf(InvalidResponseError);
    await session.respond({ requestId: ap.id, response: { kind: "decision", optionId: "allow_session" } });
    expect(await ap.answered).toEqual({ kind: "decision", optionId: "allow_session" });
    await expect(session.respond({ requestId: ap.id, response: { kind: "decision", optionId: "allow" } })).rejects.toBeInstanceOf(RequestNotLiveError);

    const q = s.question([
      { question: "用哪个库？", options: ["a", "b"] },
      { question: "要哪些？", multiSelect: true, options: ["x", "y"] },
    ]);
    await w.until((e) => e.type === "request.updated" && e.request.id === q.id);
    await session.respond({ requestId: q.id, response: { kind: "answer", text: "", answers: { q0: "b", q1: "x\ny" } } });
    expect(await q.answers).toEqual({ "用哪个库？": "b", "要哪些？": "x, y" });

    expect(await session.steer({ turnId: "trn_1", text: "顺便" })).toBe("steered");
    expect(s.steers.map((x) => x.text)).toEqual(["顺便"]);
    await session.compact?.();
    expect(s.compactions).toEqual([null]);
    await session.interrupt({ turnId: "trn_1" });
    expect(await w.until(terminal)).toMatchObject({ status: "interrupted" });

    s.crash();
    expect(await w.exit).toEqual({ code: 1, signal: null });
    expect(w.events.at(-1)).toMatchObject({ type: "session.updated", status: "exited" });
  });

  it("CLI 起不来：开会话失败，假 runner 的标准输入关掉后进程退出码 0", async () => {
    const fake = new FakeClaudeRunner({ openError: () => "claude 退出了" });
    const pm = realProcesses();
    const err = await fake
      .factory()(pm, runtime())
      .openSession(input())
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeOpenError);
    expect((err as Error).message).toContain("claude 退出了");
    const [k] = [...pm.kids.values()];
    expect(await k!.exited).toEqual({ code: 0, signal: null });
  });
});
