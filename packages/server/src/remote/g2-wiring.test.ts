// SPDX-License-Identifier: GPL-3.0-or-later
// G2（m7-spec 3.2、4.6 第 5 条、6.2–6.5）：工作区在哪台机器、哪些远端进程记录确认不了；动作按机器接线、写索引的动作推迟；
// 重连后服务器上的陈旧锁只在能证明平台干过活、没有确认不了的进程的工作区里交给助手判断。都是假的读模型和假 Host，不碰文件、不连网。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EffectRecord, Machine } from "@opendots/contracts";
import { sha256Hex } from "@opendots/core";
import { createEffectHandlers, type EffectRegistryDeps } from "../effects/registry.ts";
import type { Host, UnlockIndexResult } from "../host/api.ts";
import { resolvePaths } from "../runtime/basics.ts";
import { handleRemoteStaleLocks } from "../runtime/stale-locks.ts";
import { tmpName } from "../runtime/tmp.ts";
import { fx } from "../store/fixtures.ts";
import { EffectFatalError, type ReadStore } from "../types.ts";
import { isMachineUnavailableError, MachineUnavailableError } from "./errors.ts";
import { machineOfWorkspace, unconfirmedOnMachine, workspaceOfProcess, workspaceUnconfirmedProcesses } from "./workspace-machine.ts";

const SINCE = "2026-11-29T10:00:00.000Z";
const BEFORE = "2026-11-29T09:00:00.000Z";
const AFTER = "2026-11-29T11:00:00.000Z";
const WT = "/home/alice/.opendots-remote/clients/abc/worktrees";

type Rows = Record<string, Record<string, unknown>[]>;

/** 只实现 get 和按字段相等（或者在数组里）的 find。 */
function fakeStore(rows: Rows): ReadStore & { finds: { c: string; where: Record<string, unknown> }[] } {
  const all = (c: string) => rows[c] ?? [];
  const finds: { c: string; where: Record<string, unknown> }[] = [];
  return {
    finds,
    get: (c: string, id: string) => all(c).find((r) => r.id === id) ?? null,
    find: (c: string, where: Record<string, unknown> = {}) => {
      finds.push({ c, where });
      return all(c).filter((r) => Object.entries(where).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v)));
    },
    settings: () => ({ workspace: { maxNewFileMB: 10 } }),
  } as unknown as ReadStore & { finds: { c: string; where: Record<string, unknown> }[] };
}

const ready = (o: Partial<Machine> = {}): Machine => fx.machine({ link: { state: "ready", reason: null, since: SINCE }, ...o });

describe("workspace-machine", () => {
  it("machineOf(ws)：工作区 → 项目 → machineId；项目不在、机器对不上都抛错，不回落本机", () => {
    const store = fakeStore({ projects: [fx.project({ id: "prj_l" }), fx.project({ id: "prj_r", machineId: "mch_1" })] });
    expect(machineOfWorkspace(store, { id: "ws_1", projectId: "prj_l", machineId: null })).toBeNull();
    expect(machineOfWorkspace(store, { id: "ws_2", projectId: "prj_r", machineId: "mch_1" })).toBe("mch_1");
    expect(() => machineOfWorkspace(store, { id: "ws_3", projectId: "prj_r", machineId: null })).toThrow(/对不上/);
    expect(() => machineOfWorkspace(store, { id: "ws_4", projectId: "prj_l", machineId: "mch_1" })).toThrow(/对不上/);
    expect(() => machineOfWorkspace(store, { id: "ws_5", projectId: "prj_x", machineId: null })).toThrow(/不在了/);
  });

  it("确认不了：机器不在、没连着、这次连上之前的、上次清理报了杀不掉/不知道/没提到的", () => {
    const p = { id: "prc_1", updatedAt: AFTER };
    expect(unconfirmedOnMachine(null, p)).toBe(true);
    expect(unconfirmedOnMachine(fx.machine({ link: { state: "offline", reason: null, since: SINCE } }), p)).toBe(true);
    expect(unconfirmedOnMachine(ready(), p)).toBe(false);
    expect(unconfirmedOnMachine(ready(), { ...p, updatedAt: BEFORE })).toBe(true);
    expect(unconfirmedOnMachine(ready(), { ...p, updatedAt: SINCE })).toBe(true);
    for (const k of ["stuck", "unknown", "unmentioned"] as const) {
      const pc = { stuck: [], unknown: [], unmentioned: [], [k]: ["prc_1"] };
      expect(unconfirmedOnMachine(ready({ pendingCleanup: pc }), p)).toBe(true);
    }
  });

  it("按工作区筛：Agent 的看 Agent、检查的看检查记录、初始化的就是那个工作区；只看 running、只看这台机器", () => {
    const store = fakeStore({
      machines: [ready()],
      agents: [fx.agent({ id: "ag_1", workspaceId: "ws_1" })],
      checkRuns: [fx.checkRun({ id: "chk_1", workspaceId: "ws_1" })],
      processes: [
        fx.process({ id: "p_agent", ownerKind: "agent", ownerId: "ag_1", machineId: "mch_1", updatedAt: BEFORE }),
        fx.process({ id: "p_check", ownerKind: "check_run", ownerId: "chk_1", agentId: null, machineId: "mch_1", updatedAt: BEFORE }),
        fx.process({ id: "p_init", ownerKind: "workspace", ownerId: "ws_1", agentId: null, machineId: "mch_1", updatedAt: BEFORE }),
        fx.process({ id: "p_new", ownerKind: "workspace", ownerId: "ws_1", agentId: null, machineId: "mch_1", updatedAt: AFTER }),
        fx.process({ id: "p_done", ownerKind: "workspace", ownerId: "ws_1", agentId: null, machineId: "mch_1", status: "exited", updatedAt: BEFORE }),
        fx.process({ id: "p_other", ownerKind: "workspace", ownerId: "ws_2", agentId: null, machineId: "mch_1", updatedAt: BEFORE }),
        fx.process({ id: "p_local", ownerKind: "workspace", ownerId: "ws_1", agentId: null, machineId: null, updatedAt: BEFORE }),
      ],
    });
    expect(workspaceUnconfirmedProcesses(store, "mch_1", "ws_1").map((p) => p.id).sort()).toEqual(["p_agent", "p_check", "p_init"]);
    expect(workspaceOfProcess(store, { ownerKind: "agent", ownerId: "ag_gone" })).toBeNull();
  });
});

// ---------- 服务器上的陈旧锁 ----------

function fakeHost(result: (p: string) => UnlockIndexResult = (p) => ({ found: [`${p}/.git/index.lock`], removed: [`${p}/.git/index.lock`], kept: null })) {
  const unlockIndex = vi.fn(async (x: { path: string; mode: string }) => result(x.path));
  const host = {
    kind: "remote",
    machineId: "mch_1",
    pathApi: path.posix,
    dirs: { worktrees: WT, tmp: "/home/alice/.opendots-remote/clients/abc/tmp" },
    worktree: { unlockIndex, copyIgnored: vi.fn(), removeWorktreeDir: vi.fn() },
  } as unknown as Host;
  return { host, unlockIndex };
}

const rec = (body: EffectRecord["body"], o: Partial<EffectRecord> = {}): EffectRecord =>
  ({ effectId: "eff_1", status: "running", attemptCount: 1, lastError: null, createdAt: BEFORE, updatedAt: BEFORE, body, ...o }) as EffectRecord;

const QUIET = { warn: () => {}, error: () => {}, info: () => {} };

function staleWorld() {
  const wws = (id: string, o: Record<string, unknown> = {}) => ({ id, projectId: "prj_r", machineId: "mch_1", kind: "worktree", status: "ready", path: `${WT}/prj_r/${id}`, ...o });
  return {
    machines: [ready()],
    projects: [fx.project({ id: "prj_r", machineId: "mch_1", rootPath: "/srv/proj" }), fx.project({ id: "prj_l", rootPath: "/repo/l" })],
    workspaces: [
      wws("ws_gone"),
      wws("ws_moved"),
      wws("ws_idle"),
      wws("ws_blocked"),
      wws("ws_never"),
      wws("mrg_1", { kind: "merge_temp" }),
      wws("ws_root", { kind: "project_root", path: "/srv/proj" }),
      wws("ws_outside", { path: "/srv/elsewhere/ws_outside" }),
      { id: "ws_local", projectId: "prj_l", machineId: null, kind: "worktree", status: "ready", path: `${WT}/prj_l/ws_local` },
      wws("ws_removed", { status: "removed" }),
    ],
    agents: [fx.agent({ id: "ag_gone", workspaceId: "ws_gone" }), fx.agent({ id: "ag_blk", workspaceId: "ws_blocked" })],
    processes: [
      fx.process({ id: "p_gone", ownerKind: "agent", ownerId: "ag_gone", machineId: "mch_1", status: "exited", updatedAt: AFTER }),
      fx.process({ id: "p_blk", ownerKind: "agent", ownerId: "ag_blk", machineId: "mch_1", status: "running", updatedAt: BEFORE }),
    ],
  } as Rows;
}

describe("handleRemoteStaleLocks（6.4）", () => {
  it("只处理这台机器、worktrees 下面、上次连接时平台干过活、没有确认不了的进程的工作区", async () => {
    const rows = staleWorld();
    const { host, unlockIndex } = fakeHost();
    const open = [
      // 断线时挪后的（不算尝试次数，但记了 lastError）：上次连接时执行过
      rec({ type: "checkpoint.commit", payload: { agentId: "ag_x", workspaceId: "ws_moved", turnId: "t", turnOrdinal: 1, marker: "stop" } } as never, { status: "pending", attemptCount: 0, lastError: "服务器 mch_1 的连接断了" }),
      // 还没执行过的
      rec({ type: "checkpoint.commit", payload: { agentId: "ag_x", workspaceId: "ws_never", turnId: "t", turnOrdinal: 1, marker: "stop" } } as never, { status: "pending", attemptCount: 0 }),
      // 被挡住的工作区里的动作也执行过
      rec({ type: "checkpoint.commit", payload: { agentId: "ag_x", workspaceId: "ws_blocked", turnId: "t", turnOrdinal: 1, marker: "stop" } } as never),
      rec({ type: "merge.check", payload: { projectId: "prj_r", mergeId: "mrg_1" } } as never),
      rec({ type: "checkpoint.commit", payload: { agentId: "ag_x", workspaceId: "ws_local", turnId: "t", turnOrdinal: 1, marker: "stop" } } as never),
      rec({ type: "checkpoint.commit", payload: { agentId: "ag_x", workspaceId: "ws_outside", turnId: "t", turnOrdinal: 1, marker: "stop" } } as never),
      rec({ type: "checkpoint.commit", payload: { agentId: "ag_x", workspaceId: "ws_removed", turnId: "t", turnOrdinal: 1, marker: "stop" } } as never),
    ];
    const report = await handleRemoteStaleLocks({ machineId: "mch_1", host, git: {} as never, store: fakeStore(rows), openEffects: () => open, gone: ["p_gone"], logger: QUIET });
    const asked = unlockIndex.mock.calls.map((c) => c[0]);
    expect(asked.every((a) => a.mode === "stale")).toBe(true);
    expect(asked.map((a) => a.path).sort()).toEqual([`${WT}/prj_r/mrg_1`, `${WT}/prj_r/ws_gone`, `${WT}/prj_r/ws_moved`].sort());
    expect(report.removed).toHaveLength(3);
    expect(report.kept).toEqual([]);
  });

  it("助手说不能删的记成 kept；有一个归不到工作区的确认不了的进程，一个都不碰", async () => {
    const rows = staleWorld();
    const { host } = fakeHost((p) => ({ found: [`${p}/.git/index.lock`], removed: [], kept: "没能确认上一次连接时平台的 git 都已结束" }));
    const r = await handleRemoteStaleLocks({ machineId: "mch_1", host, git: {} as never, store: fakeStore(rows), openEffects: () => [], gone: ["p_gone"], logger: QUIET });
    expect(r).toEqual({ removed: [], kept: [{ lock: `${WT}/prj_r/ws_gone/.git/index.lock`, reason: "没能确认上一次连接时平台的 git 都已结束" }], interrupted: [] });

    rows.processes!.push(fx.process({ id: "p_orphan", ownerKind: "agent", ownerId: "ag_missing", machineId: "mch_1", status: "running", updatedAt: BEFORE }));
    const again = fakeHost();
    const r2 = await handleRemoteStaleLocks({ machineId: "mch_1", host: again.host, git: {} as never, store: fakeStore(rows), openEffects: () => [], gone: ["p_gone"], logger: QUIET });
    expect(again.unlockIndex).not.toHaveBeenCalled();
    expect(r2.removed).toEqual([]);
  });
});

// ---------- 动作按机器接线 ----------

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

async function effects(rows: Rows, o: { settled?: boolean; gitStub?: boolean; sandbox?: (m: string | null) => unknown } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "od-g2-fx-"));
  roots.push(root);
  const store = fakeStore(rows);
  const gitCalls: (string | null)[] = [];
  const removeManaged = vi.fn(async () => {});
  const host = {
    kind: "remote",
    machineId: "mch_1",
    pathApi: path.posix,
    dirs: { worktrees: WT, tmp: "/home/alice/.opendots-remote/clients/abc/tmp" },
    fs: { removeManaged },
    worktree: {},
  } as unknown as Host;
  const handlers = createEffectHandlers({
    paths: resolvePaths(root, path.join(root, "key")),
    store,
    supervisor: { handlers: () => ({}), isLive: () => false, forgetIf: () => {} },
    dots: {},
    processes: { terminateOwner: async () => [] },
    gitFor: (m: string | null) => {
      gitCalls.push(m);
      // 走到 git 就停：只看接到了哪台机器（gitStub：给个空壳，后面一用就失败）
      if (o.gitStub) return {};
      throw new MachineUnavailableError(m ?? "local", "测试：不跑 git");
    },
    hostFor: (m: string | null) => {
      if (m === null) throw new Error("测试：远端的动作不该取本机的 Host");
      return host;
    },
    sandbox: o.sandbox ?? (() => ({})),
    probe: async () => {},
    machineSettled: () => o.settled ?? true,
  } as unknown as EffectRegistryDeps);
  const ctx = { attempt: 1, signal: new AbortController().signal };
  const run = (type: string, payload: Record<string, unknown>, effectId = "eff_1") => (handlers as Record<string, (e: never, c: typeof ctx) => Promise<unknown>>)[type]!({ effectId, body: { type, payload } } as never, ctx);
  return { store, handlers, run, gitCalls, removeManaged };
}

function remoteRows(): Rows {
  return {
    machines: [ready()],
    projects: [fx.project({ id: "prj_r", machineId: "mch_1", rootPath: "/srv/proj" })],
    workspaces: [fx.workspace({ id: "ws_r", projectId: "prj_r", machineId: "mch_1", kind: "worktree", path: `${WT}/prj_r/ws_r`, branch: "od/x" })],
    agents: [fx.agent({ id: "ag_r", workspaceId: "ws_r", machineId: "mch_1", status: "archived" })],
    processes: [],
    merges: [fx.merge({ id: "mrg_1", projectId: "prj_r", checkedOutAt: "/srv/proj", mergeCommit: "a".repeat(40), oldTarget: "b".repeat(40) })],
  };
}

const cp = { agentId: "ag_r", workspaceId: "ws_r", turnId: "trn_1", turnOrdinal: 1, marker: "stop" };
const mu = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

describe("动作按机器接线（3.2、4.6 第 5 条、6.5）", () => {
  it("建 worktree、删工作区、检查点：用工作区所在机器的 git", async () => {
    const t = await effects(remoteRows());
    for (const [type, payload] of [
      ["workspace.create_worktree", { workspaceId: "ws_r" }],
      ["workspace.remove", { workspaceId: "ws_r" }],
      ["checkpoint.commit", cp],
    ] as const) {
      const e = await mu(t.run(type, payload));
      expect(isMachineUnavailableError(e), type).toBe(true);
    }
    expect(t.gitCalls).toEqual(["mch_1", "mch_1", "mch_1"]);
  });

  it("检查点：工作区里有确认不了的进程、这次连上后的清理还没做完，推迟（MachineUnavailableError），不取 git", async () => {
    const rows = remoteRows();
    rows.processes!.push(fx.process({ id: "prc_old", ownerKind: "agent", ownerId: "ag_r", machineId: "mch_1", updatedAt: BEFORE }));
    const t = await effects(rows);
    const e = (await mu(t.run("checkpoint.commit", cp))) as Error;
    expect(isMachineUnavailableError(e)).toBe(true);
    expect(e.message).toMatch(/没确认结束的进程/);
    expect(t.gitCalls).toEqual([]);

    const u = await effects(remoteRows(), { settled: false });
    const e2 = (await mu(u.run("checkpoint.commit", cp))) as Error;
    expect(isMachineUnavailableError(e2)).toBe(true);
    expect(e2.message).toMatch(/还没清完/);
    expect(u.gitCalls).toEqual([]);
  });

  it("机器删了、工作区和项目记的机器对不上：直接失败（EffectFatalError），不回落本机", async () => {
    const gone = remoteRows();
    gone.machines = [];
    const t = await effects(gone);
    expect(await mu(t.run("checkpoint.commit", cp))).toBeInstanceOf(EffectFatalError);
    const bad = remoteRows();
    (bad.workspaces![0] as Record<string, unknown>).machineId = null;
    const u = await effects(bad);
    expect(await mu(u.run("workspace.create_worktree", { workspaceId: "ws_r" }))).toBeInstanceOf(EffectFatalError);
    expect([...t.gitCalls, ...u.gitCalls]).toEqual([]);
  });

  it("merge.apply：清理没做完先推迟；持有者按项目和路径一起找", async () => {
    const u = await effects(remoteRows(), { settled: false });
    expect(isMachineUnavailableError(await mu(u.run("merge.apply", { mergeId: "mrg_1" })))).toBe(true);
    expect(u.gitCalls).toEqual([]);
    const t = await effects(remoteRows(), { gitStub: true });
    await mu(t.run("merge.apply", { mergeId: "mrg_1" }));
    expect(t.gitCalls).toEqual(["mch_1"]);
    expect(t.store.finds.find((f) => f.c === "workspaces")?.where).toEqual({ projectId: "prj_r", path: "/srv/proj" });
  });

  it("归档服务器上的 Agent：私有临时目录经那台机器的 host.fs.removeManaged 删", async () => {
    const t = await effects(remoteRows());
    await t.run("process.terminate", { ownerKind: "agent", ownerId: "ag_r", processId: null, reason: "archive" });
    expect(t.removeManaged).toHaveBeenCalledWith(`/home/alice/.opendots-remote/clients/abc/tmp/agents/${tmpName("ag_r")}`);
  });
});

describe("服务器上的检查、初始化、合并检查（W1，m7-spec 6.6）", () => {
  const checkRun = { checkRunId: "chk_1", workspaceId: "ws_r", agentId: null, generation: 0, preset: "workspace_write", network: false };
  const check = { ...checkRun, agentId: "ag_r", kind: "check" };
  const scope = { agentId: "ag_r", workspaceId: "ws_r", turnId: "trn_1" };
  function finishingRows() {
    const rows = remoteRows();
    const identity = { machineIdHash: "a".repeat(64), uid: 1000 };
    const hostKeys = [`SHA256:${"A".repeat(43)}`];
    rows.machines = [ready({ identity, hostKeys })];
    const remoteTarget = sha256Hex(JSON.stringify(["mch_1", identity.machineIdHash, identity.uid, hostKeys,
      "prj_r", "/srv/proj", "ws_r", `${WT}/prj_r/ws_r`, "od/x"]));
    rows.workOrders = [{ id: "wo_1", managed: { agentId: "ag_r", executionSessionId: "approved", remoteTarget,
      scope: { kind: "project", projectId: "prj_r", workspaceId: "ws_r" } } }];
    Object.assign(rows.agents![0]!, { workOrderId: "wo_1", status: "finishing", currentTurnId: "trn_1", preset: "workspace_write",
      finishing: { step: 4, turnId: "trn_1", checkRunId: "chk_1", scopeEffectId: "eff_scope" } });
    rows.agentTurns = [fx.agentTurn({ id: "trn_1", agentId: "ag_r", workOrderId: "wo_1", status: "completed", checkRunId: "chk_1" })];
    rows.checkRuns = [fx.checkRun({ id: "chk_1", agentId: "ag_r", workspaceId: "ws_r", turnId: "trn_1" })];
    return rows;
  }

  it.each(["identity", "lost", "turn"] as const)("受管收尾出队时核对执行机、收尾状态和轮次 · %s", async why => {
    const rows = finishingRows();
    if (why === "identity") rows.machines![0]!.identity = { machineIdHash: "b".repeat(64), uid: 1000 };
    if (why === "lost") Object.assign(rows.agents![0]!, { status: "failed", finishing: null });
    if (why === "turn") rows.agents![0]!.currentTurnId = "trn_other";
    const sandbox = vi.fn(() => ({}));
    const t = await effects(rows, { sandbox });
    await expect(t.run("check_run.execute", check)).rejects.toBeInstanceOf(EffectFatalError);
    await expect(t.run("scope_check.execute", scope, "eff_scope")).rejects.toBeInstanceOf(EffectFatalError);
    expect(sandbox).not.toHaveBeenCalled();
    expect(t.gitCalls).toEqual([]);
  });

  it("只执行当前收尾的范围检查和项目检查，等待沙箱时断线也要停下", async () => {
    const rows = finishingRows();
    const sandbox = vi.fn(async () => {
      Object.assign(rows.agents![0]!, { status: "failed", finishing: null });
      return {};
    });
    const t = await effects(rows, { sandbox });
    await expect(t.run("scope_check.execute", scope, "old")).rejects.toBeInstanceOf(EffectFatalError);
    rows.checkRuns![0]!.turnId = "trn_other";
    await expect(t.run("check_run.execute", check)).rejects.toBeInstanceOf(EffectFatalError);
    rows.checkRuns![0]!.turnId = "trn_1";
    expect(sandbox).not.toHaveBeenCalled();
    expect(t.gitCalls).toEqual([]);
    // 正确的范围检查能走到远端 Git 桩，正确的项目检查则在沙箱返回后失效。
    await expect(t.run("scope_check.execute", scope, "eff_scope")).rejects.toBeInstanceOf(MachineUnavailableError);
    await expect(t.run("check_run.execute", check)).rejects.toBeInstanceOf(EffectFatalError);
    expect(sandbox).toHaveBeenCalledTimes(1);
    expect(t.gitCalls).toEqual(["mch_1"]);
  });

  it("普通远端检查不依赖受管收尾状态", async () => {
    const t = await effects(remoteRows());
    await expect(t.run("check_run.execute", check)).rejects.toBeInstanceOf(MachineUnavailableError);
    await expect(t.run("scope_check.execute", scope)).rejects.toBeInstanceOf(MachineUnavailableError);
    expect(t.gitCalls).toEqual(["mch_1", "mch_1"]);
  });

  it("工作区里还有确认不了的进程、这次连上后的清理没做完：推迟，不取沙箱参数、不跑", async () => {
    const rows = remoteRows();
    rows.processes!.push(fx.process({ id: "prc_old", ownerKind: "check_run", ownerId: "chk_0", machineId: "mch_1", workspaceId: "ws_r", updatedAt: BEFORE } as never));
    rows.processes!.push(fx.process({ id: "prc_old2", ownerKind: "agent", ownerId: "ag_r", machineId: "mch_1", updatedAt: BEFORE }));
    const asked: (string | null)[] = [];
    const t = await effects(rows, { sandbox: (m) => (asked.push(m), {}) });
    for (const [type, payload] of [
      ["check_run.execute", checkRun],
      ["workspace.init", { workspaceId: "ws_r", checkRunId: "chk_2" }],
    ] as const) {
      const e = (await mu(t.run(type, payload))) as Error;
      expect(isMachineUnavailableError(e), type).toBe(true);
      expect(e.message).toMatch(/没确认结束的进程/);
    }
    const u = await effects(remoteRows(), { settled: false, sandbox: (m) => (asked.push(m), {}) });
    for (const [type, payload] of [
      ["check_run.execute", checkRun],
      ["workspace.init", { workspaceId: "ws_r", checkRunId: "chk_2" }],
      ["merge.check", { mergeId: "mrg_1", checkRunId: "chk_3" }],
    ] as const) {
      const e = (await mu(u.run(type, payload))) as Error;
      expect(isMachineUnavailableError(e), type).toBe(true);
      expect(e.message).toMatch(/还没清完/);
    }
    expect(asked).toEqual([]);
    expect([...t.gitCalls, ...u.gitCalls]).toEqual([]);
  });

  it("清完了：沙箱参数按这台机器取（deps.sandbox 收到机器编号），取不到（还没探测完）时推迟", async () => {
    const asked: (string | null)[] = [];
    const t = await effects(remoteRows(), {
      sandbox: (m) => {
        asked.push(m);
        throw new MachineUnavailableError(m ?? "local", "沙箱还没探测完");
      },
    });
    const e = (await mu(t.run("check_run.execute", checkRun))) as Error;
    expect(isMachineUnavailableError(e)).toBe(true);
    expect(asked).toEqual(["mch_1"]);
  });
});
