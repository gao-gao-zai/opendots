// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 K2 块（m7-spec 12.5、3.4）：老事件补 machineId 等字段、机器和实例编号的投影、搬数据目录跳过服务器上的实体。
import type { CommandBodyInput, EventBody } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { Draft } from "../src/draft.ts";
import { relocationNote } from "../src/handlers/data-dir.ts";
import { MemoryState, projectionOf, upcastEntity } from "../src/memory.ts";
import { isRemoteEntity, rewriteEntityPaths } from "../src/path-rewrite.ts";
import type { Collection, Entities } from "../src/state.ts";
import { enableClaude, ensureBuiltin, setupToolset } from "./m4-a-helpers.ts";

const MID = "mch_00000000-0000-7000-8000-000000000001";
const INSTANCE = "0123456789abcdef0123456789abcdef";
const OLD = "/data/od";
const NEW = "/mnt/new/od";
const T = "2026-11-29T00:00:00.000Z";

const machine = (over: Record<string, unknown> = {}) =>
  ({
    id: MID,
    name: "gpu-1",
    sshAlias: "gpu-1",
    port: null,
    singleUserAck: true,
    enabled: true,
    hostKeys: [],
    pendingHostKeys: null,
    link: { state: "unknown", reason: null, since: T },
    lastReadyAt: null,
    facts: null,
    identity: null,
    pendingIdentity: null,
    pendingCleanup: null,
    settings: { paths: {}, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 },
    createdAt: T,
    updatedAt: T,
    ...over,
  }) as Entities["machines"];

describe("upcastEntity：老事件补里程碑 7 的字段（m7-spec 12.5）", () => {
  const cases: [Collection, string[], Record<string, unknown>][] = [
    ["projects", ["machineId"], { machineId: null }],
    ["workspaces", ["machineId"], { machineId: null }],
    ["agents", ["machineId"], { machineId: null }],
    ["processes", ["machineId"], { machineId: null }],
    ["agentRuntimes", ["machineId", "remote"], { machineId: null, remote: null }],
    ["dots", ["hostMachineIds"], { hostMachineIds: [] }],
  ];
  it.each(cases)("%s 缺 %j 的补默认值；已有的值不动", (c, keys, want) => {
    const row: Record<string, unknown> = { id: "x", workspaceId: "ws_1", executionKind: "workspace" };
    expect(upcastEntity(c, row as never)).toMatchObject(want);
    const has = Object.fromEntries(keys.map((k) => [k, k === "hostMachineIds" ? [MID] : k === "remote" ? { executable: null, configDir: null, readUserSettings: null } : MID]));
    expect(upcastEntity(c, { ...row, ...has } as never)).toMatchObject(has);
  });
});

describe("机器和实例编号的投影（m7-spec 12.2、3.4）", () => {
  it("machine.updated 写进 machines，machine.deleted 删掉", () => {
    expect(projectionOf({ type: "machine.updated", payload: machine() })).toMatchObject({ kind: "upsert", collection: "machines" });
    expect(projectionOf({ type: "machine.deleted", payload: { id: MID } })).toEqual({ kind: "delete", collection: "machines", id: MID });
    const mem = new MemoryState();
    mem.applyEvent({ type: "machine.updated", payload: machine() });
    expect(mem.get("machines", MID)?.name).toBe("gpu-1");
    mem.applyEvent({ type: "machine.deleted", payload: { id: MID } });
    expect(mem.get("machines", MID)).toBeNull();
  });

  it("实例编号只认第一条：内存读模型、草稿里都一样", () => {
    const first: EventBody = { type: "remote.instance_created", payload: { instanceId: INSTANCE } };
    const second: EventBody = { type: "remote.instance_created", payload: { instanceId: "f".repeat(32) } };
    expect(projectionOf(first)).toEqual({ kind: "platform_state", key: "remote_instance", value: { instanceId: INSTANCE }, keepExisting: true });
    const mem = new MemoryState();
    expect(mem.platformState("remote_instance")).toBeNull();
    // 同一批里：草稿先看到自己发的那条
    const d = new Draft(mem, { now: T, actor: "user", newId: (k: string) => `${k}_1` } as never);
    d.emit(first);
    expect(d.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    d.emit(second);
    expect(d.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    mem.applyEvent(first);
    mem.applyEvent(second);
    expect(mem.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
    // 读模型里已经有了：草稿不拿后来的那条盖掉
    const d2 = new Draft(mem, { now: T, actor: "user", newId: (k: string) => `${k}_2` } as never);
    d2.emit(second);
    expect(d2.platformState("remote_instance")).toEqual({ instanceId: INSTANCE });
  });
});

describe("搬数据目录跳过服务器上的实体（m7-spec 12.5）", () => {
  it("rewriteEntityPaths：带 machineId 的不改，哪怕路径和本机的旧目录同名", () => {
    const ws = { id: "ws_1", path: `${OLD}/worktrees/p/ws_1`, machineId: null } as unknown as Entities["workspaces"];
    expect(rewriteEntityPaths("workspaces", ws, OLD, NEW)?.path).toBe(`${NEW}/worktrees/p/ws_1`);
    expect(isRemoteEntity({ ...ws, machineId: MID })).toBe(true);
    expect(isRemoteEntity(ws)).toBe(false);
    expect(rewriteEntityPaths("workspaces", { ...ws, machineId: MID }, OLD, NEW)).toBeNull();
  });

  it("data_dir.record 搬家：服务器上的工作区路径不变、Claude 会话不清、不加搬家说明；本机的照旧改", () => {
    const { s, rootWs } = setupToolset(4, { maxAgents: 10 });
    ensureBuiltin(s);
    enableClaude(s);
    const root = s.get("workspaces", rootWs);
    s.state.applyEvent({ type: "workspace.updated", payload: { ...root, id: "ws_wt", kind: "worktree", path: `${OLD}/worktrees/prj/ws_wt` } });
    s.state.applyEvent({ type: "workspace.updated", payload: { ...root, id: "ws_r", kind: "worktree", path: `${OLD}/worktrees/prj/ws_r`, machineId: MID } });
    const r = s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "我建的", brief: "看看", preset: "read_only", runtimeId: "rt:claude" } } as CommandBodyInput);
    const base = s.get("agents", (r.result as { agentId: string }).agentId);
    const remoteAgent = { ...base, id: "ag_remote", workspaceId: "ws_r", machineId: MID, status: "stopped", nativeThreadId: "thr-r", dedupeKey: null } as Entities["agents"];
    const remoteHost = { ...base, id: "ag_rhost", workspaceId: null, executionKind: "host", machineId: MID, status: "stopped", nativeThreadId: "thr-h", dedupeKey: null } as Entities["agents"];
    s.state.applyEvent({ type: "agent.updated", payload: remoteAgent });
    s.state.applyEvent({ type: "agent.updated", payload: remoteHost });
    expect(s.try("runtime", { type: "data_dir.record", payload: { path: OLD } } as CommandBodyInput).ok).toBe(true);
    expect(s.try("runtime", { type: "data_dir.record", payload: { path: NEW, from: OLD, moveId: "mov_1" } } as CommandBodyInput).ok).toBe(true);
    expect(s.get("workspaces", "ws_wt").path).toBe(`${NEW}/worktrees/prj/ws_wt`);
    expect(s.get("workspaces", "ws_r").path).toBe(`${OLD}/worktrees/prj/ws_r`);
    expect(s.get("agents", "ag_remote").nativeThreadId).toBe("thr-r");
    expect(s.get("agents", "ag_rhost").nativeThreadId).toBe("thr-h");
    const d = new Draft(s.state, { now: T, actor: "user", newId: (k: string) => `${k}_n` } as never);
    expect(relocationNote(d, s.get("agents", "ag_remote"))).toBeNull();
    expect(relocationNote(d, s.get("agents", "ag_rhost"))).toBeNull();
  });

  it("合并没有 machineId：项目在服务器上的，checkedOutAt 不改，哪怕和本机的旧目录同名；本机项目的照旧改", () => {
    const { s, rootWs } = setupToolset(4, { maxAgents: 10 });
    const root = s.get("workspaces", rootWs);
    const prj = s.get("projects", root.projectId);
    s.state.applyEvent({ type: "project.created", payload: { ...prj, id: "prj_r", rootPath: "/data/od/x", machineId: MID } } as EventBody);
    const merge = (id: string, projectId: string) =>
      ({ id, projectId, dotId: "dot_x", workOrderId: null, sourceBranch: "a", targetBranch: "main", status: "blocked", oldTarget: null, mergeCommit: null, tree: null,
        conflictFiles: [], checkRunId: null, tempWorkspaceId: null, checkedOutAt: `${OLD}/x`, attempt: 1, message: null, createdAt: T, updatedAt: T, checkSkip: null }) as Entities["merges"];
    s.state.applyEvent({ type: "merge.updated", payload: merge("mrg_l", root.projectId) } as EventBody);
    s.state.applyEvent({ type: "merge.updated", payload: merge("mrg_r", "prj_r") } as EventBody);
    expect(rewriteEntityPaths("merges", s.get("merges", "mrg_r"), OLD, NEW)?.checkedOutAt).toBe(`${NEW}/x`);
    expect(rewriteEntityPaths("merges", s.get("merges", "mrg_r"), OLD, NEW, { remoteProjectIds: new Set(["prj_r"]) })).toBeNull();
    expect(s.try("runtime", { type: "data_dir.record", payload: { path: OLD } } as CommandBodyInput).ok).toBe(true);
    expect(s.try("runtime", { type: "data_dir.record", payload: { path: NEW, from: OLD, moveId: "mov_1" } } as CommandBodyInput).ok).toBe(true);
    expect(s.get("merges", "mrg_l").checkedOutAt).toBe(`${NEW}/x`);
    expect(s.get("merges", "mrg_r").checkedOutAt).toBe(`${OLD}/x`);
  });
});
