// SPDX-License-Identifier: GPL-3.0-or-later
import * as C from "@opendots/contracts";
import type { EventBody } from "@opendots/contracts";
import { MemoryState, relocatePath, rewriteEntityPaths, type Collection } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { Projector, rebuildProjections } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";

const T = "2026-11-15T00:00:00.000Z";
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup() {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const mem = new MemoryState();
  let n = 0;
  const emit = (...bodies: EventBody[]) =>
    db.tx(() => {
      for (const body of bodies) {
        const e = appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
        projector.apply(e);
        mem.applyEvent(body, `cmd_${n}`);
      }
    });
  return { db, store, mem, emit };
}

const OLD = "/data/od";
const NEW = "/mnt/new/od";

function seed(): EventBody[] {
  return [
    { type: "project.created", payload: fx.project({ rootPath: "/repo/demo" }) },
    { type: "workspace.updated", payload: fx.workspace({ id: "ws_1", kind: "worktree", path: `${OLD}/worktrees/prj_1/ws_1` }) },
    // 前缀边界：/data/odx 不在 /data/od 里
    { type: "workspace.updated", payload: fx.workspace({ id: "ws_2", kind: "worktree", path: "/data/odx/worktrees/prj_1/ws_2" }) },
    { type: "workspace.updated", payload: fx.workspace({ id: "ws_3", kind: "project_root", path: "/repo/demo" }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_1", workspaceId: "ws_1", stateDir: `${OLD}/agents/ag_1` }) },
    { type: "agent.updated", payload: fx.agent({ id: "ag_2", workspaceId: "ws_2", stateDir: "/data/odx/agents/ag_2" }) },
    { type: "agent_turn.updated", payload: fx.agentTurn({ id: "agt_1", agentId: "ag_1", reportFile: `${OLD}/reports/agt_1.md` }) },
    { type: "item.updated", payload: fx.item({ id: "itm_1", outputFile: `${OLD}/outputs/itm_1.log` }) },
    { type: "item.updated", payload: fx.item({ id: "itm_2", ordinal: 1, outputFile: "/elsewhere/out.log" }) },
    { type: "merge.updated", payload: fx.merge({ id: "mrg_1", status: "applying", checkedOutAt: `${OLD}/worktrees/prj_1/ws_1` }) },
    {
      type: "runtime.updated",
      payload: fx.agentRuntime({
        id: "rt:acp:uv",
        launch: { command: `${OLD}/acp/x/1.0/bin/agent`, args: ["--root", OLD, `${OLD}/acp/x`], env: { HOME_DIR: `${OLD}/agents` }, secretEnv: {}, registryId: null, registryVersion: null, levels: {} },
      }),
    },
    { type: "settings.updated", payload: { ...C.DEFAULT_SETTINGS, codex: { ...C.DEFAULT_SETTINGS.codex, codexHome: `${OLD}/codex-home` } } },
  ];
}

const moved = (): EventBody => ({ type: "data_dir.moved", payload: { moveId: "mov_1", from: OLD, to: NEW } });

function snapshot(store: SqliteStore, db: Db) {
  const out: Record<string, unknown> = {};
  for (const c of ["workspaces", "agents", "agentTurns", "items", "merges", "agentRuntimes"] as Collection[]) out[c] = store.find(c, {});
  out.settings = store.settings();
  out.wsIndex = db.all("SELECT workspace_id, path FROM workspaces ORDER BY workspace_id");
  return out;
}

describe("relocatePath（前缀按整段比）", () => {
  it("等于旧目录、在旧目录下的换；/a/b 不匹配 /a/bc", () => {
    expect(relocatePath("/a/b", "/a/b", "/x")).toBe("/x");
    expect(relocatePath("/a/b/c/d", "/a/b", "/x")).toBe("/x/c/d");
    expect(relocatePath("/a/bc", "/a/b", "/x")).toBeNull();
    expect(relocatePath("/a/bc/d", "/a/b", "/x")).toBeNull();
    expect(relocatePath("/a", "/a/b", "/x")).toBeNull();
    // 旧目录写成带结尾分隔符的也一样
    expect(relocatePath("/a/b/c", "/a/b/", "/x")).toBe("/x/c");
  });

  it("Windows：不分大小写、两种分隔符都认", () => {
    expect(relocatePath("C:\\Users\\U\\.opendots\\worktrees\\p", "c:\\users\\u\\.opendots", "D:\\od")).toBe("D:\\od\\worktrees\\p");
    expect(relocatePath("C:/Users/U/.opendots/x", "C:\\Users\\U\\.opendots", "D:\\od")).toBe("D:\\od\\x");
    expect(relocatePath("C:\\Users\\U\\.opendotsx", "C:\\Users\\U\\.opendots", "D:\\od")).toBeNull();
  });

  it("根目录、空串不当旧目录", () => {
    expect(relocatePath("/a", "/", "/x")).toBeNull();
    expect(relocatePath("/a", "", "/x")).toBeNull();
  });
});

describe("data_dir.moved 的投影", () => {
  it("读模型里旧目录下的绝对路径都换成新目录；外面的、前缀相近的不动；SQLite 和内存一致", () => {
    const { db, store, mem, emit } = setup();
    emit(...seed());
    emit(moved());
    expect(store.get("workspaces", "ws_1")?.path).toBe(`${NEW}/worktrees/prj_1/ws_1`);
    expect(store.get("workspaces", "ws_2")?.path).toBe("/data/odx/worktrees/prj_1/ws_2");
    expect(store.get("workspaces", "ws_3")?.path).toBe("/repo/demo");
    expect(store.get("agents", "ag_1")?.stateDir).toBe(`${NEW}/agents/ag_1`);
    expect(store.get("agents", "ag_2")?.stateDir).toBe("/data/odx/agents/ag_2");
    expect(store.get("agentTurns", "agt_1")?.reportFile).toBe(`${NEW}/reports/agt_1.md`);
    expect(store.get("items", "itm_1")?.outputFile).toBe(`${NEW}/outputs/itm_1.log`);
    expect(store.get("items", "itm_2")?.outputFile).toBe("/elsewhere/out.log");
    const rt = store.get("agentRuntimes", "rt:acp:uv");
    expect(rt?.launch?.command).toBe(`${NEW}/acp/x/1.0/bin/agent`);
    expect(rt?.launch?.args).toEqual(["--root", NEW, `${NEW}/acp/x`]);
    expect(rt?.launch?.env).toEqual({ HOME_DIR: `${NEW}/agents` });
    expect(store.settings().codex.codexHome).toBe(`${NEW}/codex-home`);
    // Merge.checkedOutAt 和 Workspace.path 一起换：进行中的合并按 checkedOutAt 还能找到工作区
    const m = store.get("merges", "mrg_1");
    expect(m?.checkedOutAt).toBe(`${NEW}/worktrees/prj_1/ws_1`);
    expect(store.find("workspaces", {}).find((w) => w.path === m?.checkedOutAt)?.id).toBe("ws_1");
    // 索引列跟着实体一起改
    expect(db.get<{ path: string }>("SELECT path FROM workspaces WHERE workspace_id = 'ws_1'")?.path).toBe(`${NEW}/worktrees/prj_1/ws_1`);
    // 内存读模型一样
    for (const c of ["workspaces", "agents", "agentTurns", "items", "merges", "agentRuntimes"] as Collection[]) expect(store.find(c, {}), c).toEqual(mem.find(c, {}));
    expect(store.settings()).toEqual(mem.settings());
    // 事件本身不改（D-129）
    const ev = db.all<{ payload_json: string }>("SELECT payload_json FROM events WHERE event_type = 'workspace.updated'");
    expect(ev.some((r) => r.payload_json.includes(`${OLD}/worktrees/prj_1/ws_1`))).toBe(true);
  });

  it("服务器上的项目的合并（m7-spec 12.5）：checkedOutAt 是服务器上的路径，碰巧在旧目录下也不改；SQLite、内存、重放一致", () => {
    const { db, store, mem, emit } = setup();
    emit(...seed());
    emit(
      { type: "machine.updated", payload: fx.machine() },
      { type: "project.created", payload: fx.project({ id: "prj_r", rootPath: `${OLD}/srv`, machineId: "mch_1" }) },
      { type: "merge.updated", payload: fx.merge({ id: "mrg_r", projectId: "prj_r", status: "applying", checkedOutAt: `${OLD}/srv/wt` }) },
    );
    emit(moved());
    expect(store.get("merges", "mrg_1")?.checkedOutAt).toBe(`${NEW}/worktrees/prj_1/ws_1`);
    expect(store.get("merges", "mrg_r")?.checkedOutAt).toBe(`${OLD}/srv/wt`);
    expect(mem.get("merges", "mrg_r")?.checkedOutAt).toBe(`${OLD}/srv/wt`);
    expect(store.find("merges", {})).toEqual(mem.find("merges", {}));
    rebuildProjections(db);
    expect(store.get("merges", "mrg_r")?.checkedOutAt).toBe(`${OLD}/srv/wt`);
    expect(store.get("merges", "mrg_1")?.checkedOutAt).toBe(`${NEW}/worktrees/prj_1/ws_1`);
  });

  it("清空读模型后重放全部事件，结果和当时一样（包括搬家之后又写进来的新路径）", () => {
    const { db, store, emit } = setup();
    emit(...seed());
    emit(moved());
    // 搬家之后再写的实体已经是新路径，重放时不该被搬家事件（排在它前面）改动
    emit({ type: "workspace.updated", payload: fx.workspace({ id: "ws_4", kind: "worktree", path: `${NEW}/worktrees/prj_1/ws_4` }) });
    // 第二次搬家：从新目录再搬回一个名字更长的目录
    emit({ type: "data_dir.moved", payload: { moveId: "mov_2", from: NEW, to: `${NEW}-2` } });
    const before = snapshot(store, db);
    expect((before.workspaces as C.Workspace[]).find((w) => w.id === "ws_4")?.path).toBe(`${NEW}-2/worktrees/prj_1/ws_4`);
    db.run("DELETE FROM workspaces");
    db.run("UPDATE agents SET payload_json = '{}'");
    rebuildProjections(db);
    expect(snapshot(store, db)).toEqual(before);
  });

  it("改写只换值，实体别的字段不动；没有在旧目录下的路径时返回 null", () => {
    const ws = fx.workspace({ id: "ws_9", path: "/x/y" });
    expect(rewriteEntityPaths("workspaces", ws, OLD, NEW)).toBeNull();
    const ws2 = fx.workspace({ id: "ws_9", path: `${OLD}/w` });
    expect(rewriteEntityPaths("workspaces", ws2, OLD, NEW)).toEqual({ ...ws2, path: `${NEW}/w` });
  });
});
