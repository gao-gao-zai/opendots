// SPDX-License-Identifier: GPL-3.0-or-later
import * as C from "@opendots/contracts";
import type { EventBody } from "@opendots/contracts";
import { mayContainRelocatable, MemoryState, relocatePath, type Collection } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { fx } from "./fixtures.ts";
import { Projector } from "./projector.ts";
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
  return { store, mem, emit };
}

describe("review-e2: SQLite 粗筛和 relocatePath 对 Windows 路径的判断不一致", () => {
  it("用户名里有非 ASCII 大写字母（C:\\Users\\Élodie）：Workspace.path 在 SQLite 里没被改写", () => {
    const OLD = "C:\\Users\\Élodie\\.opendots";
    const NEW = "D:\\od";
    const { store, mem, emit } = setup();
    emit({ type: "workspace.updated", payload: fx.workspace({ id: "ws_1", kind: "worktree", path: `${OLD}\\worktrees\\prj_1\\ws_1` }) });
    emit({ type: "data_dir.moved", payload: { moveId: "mov_1", from: OLD, to: NEW } });
    // 内存读模型（同一份纯函数）改写了
    expect(mem.find("workspaces", {})[0]?.path).toBe(`${NEW}\\worktrees\\prj_1\\ws_1`);
    // SQLite 读模型应该一样
    expect(store.get("workspaces", "ws_1")?.path).toBe(`${NEW}\\worktrees\\prj_1\\ws_1`);
  });

  it("值里用的是正斜杠（C:/Users/U/.opendots/...）：relocatePath 认，SQLite 的粗筛不认", () => {
    const OLD = "C:\\Users\\U\\.opendots";
    const NEW = "D:\\od";
    const { store, mem, emit } = setup();
    emit({ type: "workspace.updated", payload: fx.workspace({ id: "ws_1", kind: "worktree", path: "C:/Users/U/.opendots/worktrees/prj_1/ws_1" }) });
    emit({ type: "data_dir.moved", payload: { moveId: "mov_1", from: OLD, to: NEW } });
    expect(mem.find("workspaces", {})[0]?.path).toBe(`${NEW}\\worktrees\\prj_1\\ws_1`);
    expect(store.get("workspaces", "ws_1")?.path).toBe(`${NEW}\\worktrees\\prj_1\\ws_1`);
  });
});

describe("review-e2: Windows 写法的路径，SQLite 读模型和 MemoryState 改写结果一样（不变量 25）", () => {
  const OLD = "C:\\Users\\Élodie\\.opendots";
  const NEW = "D:\\Données\\od";
  const cases: [string, string][] = [
    ["ws_exact", `${OLD}\\worktrees\\prj_1\\ws_exact`],
    ["ws_lower", "c:\\users\\élodie\\.opendots\\worktrees\\prj_1\\ws_lower"],
    ["ws_upper", "C:\\USERS\\ÉLODIE\\.OPENDOTS\\worktrees\\prj_1\\ws_upper"],
    ["ws_slash", "C:/Users/Élodie/.opendots/worktrees/prj_1/ws_slash"],
    ["ws_mixed", "c:/users\\ÉLODIE/.opendots\\worktrees/prj_1/ws_mixed"],
    ["ws_self", OLD],
    // 前缀按整段比：.opendotsx 不在 .opendots 里
    ["ws_boundary", "C:\\Users\\Élodie\\.opendotsx\\worktrees\\prj_1\\ws_boundary"],
    ["ws_other", "E:\\elsewhere\\ws_other"],
    // 路径里有要转义的字符
    ["ws_quote", `${OLD}\\worktrees\\prj_1\\a"b`],
  ];

  it("各种写法、各个集合和设置", () => {
    const { store, mem, emit } = setup();
    for (const [id, path] of cases) emit({ type: "workspace.updated", payload: fx.workspace({ id, kind: "worktree", path }) });
    emit({ type: "agent.updated", payload: fx.agent({ id: "ag_1", workspaceId: "ws_exact", stateDir: "c:/USERS/élodie/.opendots/agents/ag_1" }) });
    emit({ type: "agent_turn.updated", payload: fx.agentTurn({ id: "agt_1", agentId: "ag_1", reportFile: "C:\\users\\ÉLODIE\\.opendots\\reports\\agt_1.md" }) });
    emit({ type: "item.updated", payload: fx.item({ id: "itm_1", outputFile: "C:/Users/Élodie/.opendots/outputs/itm_1.log" }) });
    emit({ type: "merge.updated", payload: fx.merge({ id: "mrg_1", status: "applying", checkedOutAt: "c:\\users\\élodie\\.opendots\\worktrees\\prj_1\\ws_lower" }) });
    emit({
      type: "runtime.updated",
      payload: fx.agentRuntime({
        id: "rt:acp:uv",
        launch: { command: "C:/USERS/ÉLODIE/.opendots/acp/x/1.0/bin/agent.exe", args: ["--root", "c:\\users\\élodie\\.opendots"], env: { HOME_DIR: "C:\\Users\\Élodie\\.opendots\\agents" }, secretEnv: {}, registryId: null, registryVersion: null, levels: {} },
      }),
    });
    emit({ type: "settings.updated", payload: { ...C.DEFAULT_SETTINGS, codex: { ...C.DEFAULT_SETTINGS.codex, codexHome: "c:/users/ÉLODIE/.opendots/codex-home" } } });
    emit({ type: "data_dir.moved", payload: { moveId: "mov_1", from: OLD, to: NEW } });

    const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));
    for (const c of ["workspaces", "agents", "agentTurns", "items", "merges", "agentRuntimes"] as Collection[]) {
      expect(byId(store.find(c, {}) as { id: string }[]), c).toEqual(byId(mem.find(c, {}) as { id: string }[]));
    }
    expect(store.settings()).toEqual(mem.settings());
    // 真的改了（不是两边都没改）
    const ws = Object.fromEntries(store.find("workspaces", {}).map((w) => [w.id, w.path]));
    expect(ws).toMatchObject({
      ws_exact: `${NEW}\\worktrees\\prj_1\\ws_exact`,
      ws_lower: `${NEW}\\worktrees\\prj_1\\ws_lower`,
      ws_upper: `${NEW}\\worktrees\\prj_1\\ws_upper`,
      ws_slash: `${NEW}\\worktrees\\prj_1\\ws_slash`,
      ws_mixed: `${NEW}\\worktrees\\prj_1\\ws_mixed`,
      ws_self: NEW,
      ws_boundary: "C:\\Users\\Élodie\\.opendotsx\\worktrees\\prj_1\\ws_boundary",
      ws_other: "E:\\elsewhere\\ws_other",
      ws_quote: `${NEW}\\worktrees\\prj_1\\a"b`,
    });
    expect(store.get("agents", "ag_1")?.stateDir).toBe(`${NEW}\\agents\\ag_1`);
    expect(store.settings().codex.codexHome).toBe(`${NEW}\\codex-home`);
    expect(store.get("agentRuntimes", "rt:acp:uv")?.launch?.command).toBe(`${NEW}\\acp\\x\\1.0\\bin\\agent.exe`);
  });

  it("粗筛是 relocatePath 的超集：JSON 文本里能被改写的值都筛得出来", () => {
    for (const [, path] of cases) {
      const json = JSON.stringify({ path });
      if (relocatePath(path, OLD, NEW) !== null) expect(mayContainRelocatable(json, OLD), path).toBe(true);
    }
    // POSIX：区分大小写
    expect(mayContainRelocatable(JSON.stringify({ p: "/home/É/.opendots/x" }), "/home/É/.opendots")).toBe(true);
    expect(mayContainRelocatable(JSON.stringify({ p: "/home/é/.opendots/x" }), "/home/É/.opendots")).toBe(false);
  });
});
