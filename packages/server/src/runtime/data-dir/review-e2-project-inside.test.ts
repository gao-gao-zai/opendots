// SPDX-License-Identifier: GPL-3.0-or-later
// review-e2：项目目录在数据目录里面时，搬家检查放行；搬完 Project.rootPath 留在旧目录（ABS_PATH_KEEP），
// 同一个项目的 project_root 工作区（Workspace.path，ABS_PATH_REWRITE）却换到了新目录，两边对不上。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventBody } from "@opendots/contracts";
import { afterEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { appendEvent } from "../../store/event-log.ts";
import { fx } from "../../store/fixtures.ts";
import { Projector } from "../../store/projector.ts";
import { SqliteStore } from "../../store/sqlite-store.ts";
import { checkTarget } from "./check.ts";

const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

it("review-e2: 项目在数据目录里面：检查应当拦下（否则搬完项目目录和它的工作区路径分到新旧两边）", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rev-e2p-")));
  dirs.push(root);
  const OLD = join(root, "data");
  const NEW = join(root, "target");
  const proj = join(OLD, "myproj");
  mkdirSync(proj, { recursive: true });

  // 1. 搬家检查：项目目录在现在的数据目录里面
  const r = checkTarget({
    target: NEW,
    dataDir: OLD,
    source: "default",
    projects: [proj],
    worktrees: [],
    allowedDirs: [],
    configDir: join(root, "config"),
    masterKeyFile: join(root, "config", "master.key"),
    denyRead: [],
    env: { USERPROFILE: root },
    platform: process.platform,
    statfs: () => ({ type: 0xef53, bsize: 4096, bavail: 1024 * 1024 * 1024 }),
    access: () => undefined,
  });

  // 2. 放行的话，搬完读模型里是什么样
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  let n = 0;
  const emit = (body: EventBody) =>
    db.tx(() => projector.apply(appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: "2026-11-15T00:00:00.000Z" })));
  emit({ type: "project.created", payload: fx.project({ id: "prj_1", rootPath: proj }) });
  emit({ type: "workspace.updated", payload: fx.workspace({ id: "ws_root", projectId: "prj_1", kind: "project_root", path: proj }) });
  emit({ type: "data_dir.moved", payload: { moveId: "mov_1", from: OLD, to: NEW } });
  const after = { rootPath: store.get("projects", "prj_1")?.rootPath, wsPath: store.get("workspaces", "ws_root")?.path };

  // 要么检查拦下，要么搬完两边还对得上
  expect({ checkOk: r.ok, consistent: after.rootPath === after.wsPath }).not.toEqual({ checkOk: true, consistent: false });
});

it("review-e2: 项目目录、允许读的目录在数据目录里面：检查报出问题，说是哪一个", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rev-e2p-")));
  dirs.push(root);
  const OLD = join(root, "data");
  mkdirSync(join(OLD, "myproj"), { recursive: true });
  const base = {
    target: join(root, "target"),
    dataDir: OLD,
    source: "default" as const,
    worktrees: [],
    configDir: join(root, "config"),
    masterKeyFile: join(root, "config", "master.key"),
    denyRead: [],
    env: { USERPROFILE: root },
    platform: process.platform,
    statfs: () => ({ type: 0xef53, bsize: 4096, bavail: 1024 * 1024 * 1024 }),
    access: () => undefined,
  };
  const p = checkTarget({ ...base, projects: [join(root, "elsewhere"), join(OLD, "myproj")], allowedDirs: [] });
  expect(p.ok).toBe(false);
  expect(p.problems).toEqual([{ code: "project_in_data_dir", message: expect.stringContaining(join(OLD, "myproj")) }]);
  const a = checkTarget({ ...base, projects: [], allowedDirs: [OLD] });
  expect(a.problems.map((x) => x.code)).toEqual(["allowed_dir_in_data_dir"]);
  // 不在里面的照常
  expect(checkTarget({ ...base, projects: [join(root, "elsewhere")], allowedDirs: [join(root, "docs")] }).ok).toBe(true);
});
