// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 E 块后一半：data_dir.record（m5-spec 10.5、10.7、12.2"data_dir.moved 对 Agent 的处理"）。
import type { CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { Draft } from "../src/draft.ts";
import { relocationNote } from "../src/handlers/data-dir.ts";
import { MemoryState } from "../src/memory.ts";
import type { CoreSim } from "../src/testing.ts";
import { enableClaude, ensureBuiltin, setupToolset } from "./m4-a-helpers.ts";

const OLD = "/data/od";
const NEW = "/mnt/new/od";

function create(s: CoreSim, workspaceId: string, extra: Record<string, unknown> = {}): string {
  const r = s.run("user", { type: "agent.create", payload: { workspaceId, title: "我建的", brief: "把 README 改好", preset: "read_only", ...extra } } as CommandBodyInput);
  return (r.result as { agentId: string }).agentId;
}

function startOf(s: CoreSim, agentId: string) {
  return s.one("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
}

let procNo = 0;
/** 起好（拿到线程编号）再停下：status stopped，nativeThreadId 留着。 */
function startThenStop(s: CoreSim, agentId: string): void {
  const a = s.get("agents", agentId);
  const processId = `prc_e2${++procNo}`;
  s.succeed(startOf(s, agentId), { nativeThreadId: a.nativeThreadId ?? `thr-${agentId.slice(-4)}`, processId, headCommit: "c0ffee" });
  const b = s.get("agents", agentId);
  s.run("process", {
    type: "process.started",
    payload: { processId, ownerKind: "agent", ownerId: agentId, agentId, generation: b.generation, pid: 100 + procNo, startedAtOs: "x", commandLine: "agent", container: "cg" },
  });
  s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
  s.run("process", { type: "process.exited", payload: { processId, exitCode: null, terminateReason: "stop" } });
  for (const e of s.pending("checkpoint.commit", (x) => (x.body.payload as { agentId?: string }).agentId === agentId)) {
    s.succeed(e, { commit: null, skipped: "no_changes", head: "c0ffee", excludedLarge: [], excludedArtifacts: [] } as never);
  }
  expect(s.get("agents", agentId).status).toBe("stopped");
}

/** 这个 Agent 当前一轮发出去的文字。 */
function turnText(s: CoreSim, agentId: string): string {
  return s.get("agentTurns", s.get("agents", agentId).currentTurnId!).input;
}

function record(s: CoreSim, payload: Record<string, unknown>, actor: "runtime" | "user" = "runtime") {
  return s.try(actor, { type: "data_dir.record", payload } as CommandBodyInput);
}

function setup() {
  const t = setupToolset(4, { maxAgents: 10 });
  const { s, rootWs } = t;
  ensureBuiltin(s);
  enableClaude(s);
  // 一个在数据目录里的 worktree 工作区（直接放进读模型）
  const root = s.get("workspaces", rootWs);
  s.state.applyEvent({ type: "workspace.updated", payload: { ...root, id: "ws_wt", kind: "worktree", path: `${OLD}/worktrees/prj/ws_wt` } });
  const codex = create(s, "ws_wt");
  const claude = create(s, "ws_wt", { runtimeId: "rt:claude" });
  const claudeRoot = create(s, rootWs, { runtimeId: "rt:claude" });
  for (const a of [codex, claude, claudeRoot]) startThenStop(s, a);
  expect(record(s, { path: OLD }).ok).toBe(true);
  return { ...t, codex, claude, claudeRoot };
}

describe("data_dir.record", () => {
  it("只认平台自己提交的；第一次记下以后再记不变", () => {
    const { s } = setupToolset();
    expect(record(s, { path: OLD }, "user")).toMatchObject({ ok: false, code: "forbidden" });
    expect(record(s, { path: OLD })).toMatchObject({ ok: true, result: { recorded: true } });
    expect(record(s, { path: "/other" })).toMatchObject({ ok: false, code: "conflict" });
    expect(s.state.platformState("data_dir")).toMatchObject({ path: OLD, moveId: null, previous: [] });
  });

  it("搬家：先 data_dir.moved 再 data_dir.updated；读模型的路径换成新的；同一个 moveId 再记一次不变；新旧互相包含的拒绝", () => {
    const { s } = setup();
    expect(record(s, { path: `${OLD}/sub`, from: OLD, moveId: "mov_x" })).toMatchObject({ ok: false, code: "bad_request" });
    const r = record(s, { path: NEW, from: OLD, moveId: "mov_1" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const types = r.events.map((e) => e.type);
    expect(types[0]).toBe("data_dir.moved");
    expect(types.at(-1)).toBe("data_dir.updated");
    expect(s.get("workspaces", "ws_wt").path).toBe(`${NEW}/worktrees/prj/ws_wt`);
    expect(s.state.platformState("data_dir")).toMatchObject({ path: NEW, moveId: "mov_1", previous: [{ moveId: "mov_1", path: OLD, deletedAt: null }] });
    expect(record(s, { path: NEW, from: OLD, moveId: "mov_1" })).toMatchObject({ ok: false, code: "conflict" });
    // 按事件重放，读模型一样
    const replay = new MemoryState();
    for (const e of s.state.log) replay.applyEvent(e.body, e.commandId);
    expect(replay.find("workspaces", {})).toEqual(s.state.find("workspaces", {}));
    expect(replay.find("agents", {})).toEqual(s.state.find("agents", {}));
  });

  it("Agent：Codex 照常恢复；工作目录搬了的 Claude 清掉会话、开新会话带接续说明；项目根目录上的 Claude 照常恢复；下一条消息开头的说明只加一次", () => {
    const { s, codex, claude, claudeRoot } = setup();
    const codexThread = s.get("agents", codex).nativeThreadId;
    const rootThread = s.get("agents", claudeRoot).nativeThreadId;
    expect(codexThread).not.toBeNull();
    const r = record(s, { path: NEW, from: OLD, moveId: "mov_1" });
    expect(r).toMatchObject({ ok: true, result: { sessionsReset: 1 } });
    expect(s.get("agents", codex).nativeThreadId).toBe(codexThread);
    expect(s.get("agents", claude).nativeThreadId).toBeNull();
    expect(s.get("agents", claudeRoot).nativeThreadId).toBe(rootThread);

    const note = `【平台说明】工作区已从 ${OLD}/worktrees/prj/ws_wt 搬到 ${NEW}/worktrees/prj/ws_wt，之前提到的路径请换成新的。旧路径 ${OLD}/worktrees/prj/ws_wt 已经停用，不要在那里用 git。`;
    s.run("user", { type: "agent.message.send", payload: { agentId: codex, text: "接着做", from: "user" } });
    const c1 = { text: turnText(s, codex) };
    expect(c1.text).toContain(note);
    expect(c1.text).not.toContain("【平台的接续说明】");

    s.run("user", { type: "agent.message.send", payload: { agentId: claude, text: "接着做", from: "user" } });
    const k1 = { text: turnText(s, claude) };
    expect(k1.text).toContain(note);
    expect(k1.text).toContain("【平台的接续说明】");

    // 根目录上的 Agent：工作区没搬，不加说明
    s.run("user", { type: "agent.message.send", payload: { agentId: claudeRoot, text: "接着做", from: "user" } });
    expect(turnText(s, claudeRoot)).not.toContain("【平台说明】");

    // 下一轮：说明已经在发出去的一轮里了，不再加
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    expect(relocationNote(d, s.get("agents", claude))).toBeNull();
    expect(relocationNote(d, s.get("agents", codex))).toBeNull();

    // 搬家之后才建的 Agent 不加
    s.advance(1000);
    const later = create(s, "ws_wt");
    expect(turnText(s, later)).not.toContain("【平台说明】");
  });

  it("worktree repair 没修好的：工作区标初始化失败并通知；uv 装的条目标要重新安装并通知", () => {
    const { s } = setup();
    const rt = s.state.find("agentRuntimes", {})[0]!;
    const r = record(s, { path: NEW, from: OLD, moveId: "mov_1", repairFailures: [{ workspaceId: "ws_wt", message: "fatal: 不是 git 仓库" }], reinstallRuntimeIds: [rt.id] });
    expect(r.ok).toBe(true);
    expect(s.get("workspaces", "ws_wt")).toMatchObject({ status: "init_failed", path: `${NEW}/worktrees/prj/ws_wt` });
    expect(s.get("workspaces", "ws_wt").initFailReason).toContain("fatal: 不是 git 仓库");
    expect(s.get("agentRuntimes", rt.id).status).toMatchObject({ state: "not_installed" });
    const kinds = s.state.find("notifications", {}).map((n) => n.kind);
    expect(kinds).toContain("workspace_repair_failed");
    expect(kinds).toContain("runtime_reinstall_needed");
  });

  it("旧目录删了：记下 deletedAt；再记一次不变；不认识的 moveId 拒绝", () => {
    const { s } = setup();
    record(s, { path: NEW, from: OLD, moveId: "mov_1" });
    expect(record(s, { path: NEW, deletedMoveId: "mov_9" })).toMatchObject({ ok: false, code: "not_found" });
    expect(record(s, { path: NEW, deletedMoveId: "mov_1" })).toMatchObject({ ok: true, result: { recorded: true } });
    expect(s.state.platformState("data_dir")?.previous[0]?.deletedAt).not.toBeNull();
    expect(record(s, { path: NEW, deletedMoveId: "mov_1" })).toMatchObject({ ok: false, code: "conflict" });
    // 已经记过的搬家不能再记
    expect(record(s, { path: `${NEW}-2`, from: NEW, moveId: "mov_1" })).toMatchObject({ ok: false, code: "conflict" });
  });
});
