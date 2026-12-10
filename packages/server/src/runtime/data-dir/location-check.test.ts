// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DenyReadEntry } from "../env.ts";
import { checkTarget, measureDataDir, MIN_EXTRA_BYTES, type CheckInput } from "./check.ts";
import {
  assertStartable,
  canonicalPath,
  DataDirStartupError,
  isInsidePath,
  readPointer,
  resolveDataDir,
  writeMovedTo,
  writePointer,
  writeRelocating,
} from "./location.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "od-dd-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("启动时定数据目录（10.1）", () => {
  it("来源顺序：环境变量 → 指针 → 默认 ~/.opendots", () => {
    const root = tmp();
    const home = join(root, "home");
    const configDir = join(root, "config");
    const viaPtr = join(root, "via-pointer");
    mkdirSync(viaPtr);
    expect(resolveDataDir({ env: {}, home, configDir })).toEqual({ dataDir: join(home, ".opendots"), source: "default" });
    writePointer(configDir, { version: 1, dataDir: viaPtr, moveId: "mov_1", updatedAt: "t" });
    expect(readPointer(configDir)).toMatchObject({ dataDir: viaPtr, moveId: "mov_1" });
    expect(resolveDataDir({ env: {}, home, configDir })).toEqual({ dataDir: viaPtr, source: "pointer" });
    expect(resolveDataDir({ env: { OPENDOTS_DATA_DIR: join(root, "env") }, home, configDir })).toEqual({ dataDir: join(root, "env"), source: "env" });
    // 指针文件写完只剩它自己（临时文件改名了）
    expect(readdirSync(configDir)).toEqual(["data-dir.json"]);
  });

  it("指针指的目录不存在：拒绝启动，报错写明删掉 data-dir.json 从头开始", () => {
    const root = tmp();
    const configDir = join(root, "config");
    writePointer(configDir, { version: 1, dataDir: join(root, "gone"), moveId: null, updatedAt: "t" });
    expect(() => resolveDataDir({ env: {}, home: join(root, "home"), configDir })).toThrow(DataDirStartupError);
    expect(() => resolveDataDir({ env: {}, home: join(root, "home"), configDir })).toThrow(/删掉 data-dir\.json/);
  });

  it("指针文件坏了：拒绝启动", () => {
    const root = tmp();
    const configDir = join(root, "config");
    mkdirSync(configDir);
    writeFileSync(join(configDir, "data-dir.json"), "{oops");
    expect(() => resolveDataDir({ env: {}, home: root, configDir })).toThrow(DataDirStartupError);
    writeFileSync(join(configDir, "data-dir.json"), JSON.stringify({ version: 1, dataDir: "relative/path" }));
    expect(() => resolveDataDir({ env: {}, home: root, configDir })).toThrow(/认不出来/);
  });

  it("有 MOVED-TO.json 的目录不启动，写明搬到了哪里、怎么回去；有 RELOCATING.json 的不启动；不存在的可以", () => {
    const root = tmp();
    const old = join(root, "old");
    const half = join(root, "half");
    mkdirSync(old);
    mkdirSync(half);
    writeMovedTo(old, { version: 1, moveId: "mov_1", to: join(root, "new"), movedAt: "t", gitFilesRenamed: [] });
    expect(() => assertStartable(old, "pointer")).toThrow(`已经搬到 ${join(root, "new")}`);
    expect(() => assertStartable(old, "env")).toThrow(/OPENDOTS_DATA_DIR/);
    expect(() => assertStartable(old, "pointer")).toThrow(/\.git\.moved-mov_1/);
    writeRelocating(half, { version: 1, moveId: "mov_2", from: old });
    expect(() => assertStartable(half, "default")).toThrow(/复制到一半/);
    expect(() => assertStartable(join(root, "nope"), "default")).not.toThrow();
  });

  it("规范路径：解析符号链接（不存在的部分接在后面）；按整段比", () => {
    const root = tmp();
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    expect(canonicalPath(join(root, "link", "not-yet", "x"))).toBe(process.platform === "win32" ? join(root, "real", "not-yet", "x").toLowerCase() : join(root, "real", "not-yet", "x"));
    expect(isInsidePath(join(root, "link", "a"), join(root, "real"))).toBe(true);
    expect(isInsidePath(join(root, "realx"), join(root, "real"))).toBe(false);
    expect(canonicalPath("C:\\Users\\U\\Data", "win32")).toBe("c:\\users\\u\\data");
  });
});

/** 一份默认都能过的输入：数据目录、目标都在临时目录里，statfs、可写检查注入。 */
function base(root: string, over: Partial<CheckInput> = {}): CheckInput {
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  return {
    target: join(root, "target"),
    dataDir,
    source: "default",
    projects: [],
    worktrees: [],
    allowedDirs: [],
    configDir: join(root, "config"),
    masterKeyFile: join(root, "config", "master.key"),
    denyRead: [],
    env: { USERPROFILE: root },
    platform: process.platform,
    statfs: () => ({ type: 0xef53, bsize: 4096, bavail: 1024 * 1024 * 1024 }),
    access: () => undefined,
    ...over,
  };
}

const codes = (r: { problems: { code: string }[] }) => r.problems.map((p) => p.code);
const warns = (r: { warnings: { code: string }[] }) => r.warnings.map((p) => p.code);

describe("搬家前的检查（10.2）", () => {
  it("默认的输入能过；不存在、空目录都可以", () => {
    const root = tmp();
    expect(checkTarget(base(root))).toMatchObject({ ok: true, problems: [], warnings: [] });
    mkdirSync(join(root, "target"));
    expect(checkTarget(base(root)).ok).toBe(true);
  });

  it("目标：要绝对路径；已存在的要是空目录；上级目录存在、可写", () => {
    const root = tmp();
    expect(codes(checkTarget(base(root, { target: "relative/x" })))).toEqual(["not_absolute"]);
    mkdirSync(join(root, "target"));
    writeFileSync(join(root, "target", "f"), "x");
    expect(codes(checkTarget(base(root)))).toContain("not_empty");
    writeFileSync(join(root, "file"), "x");
    expect(codes(checkTarget(base(root, { target: join(root, "file") })))).toContain("not_directory");
    expect(codes(checkTarget(base(root, { target: join(root, "no", "such", "t") })))).toContain("parent_missing");
    const ro = checkTarget(
      base(root, {
        target: join(root, "t2"),
        access: () => {
          throw new Error("EACCES");
        },
      }),
    );
    expect(codes(ro)).toContain("parent_not_writable");
  });

  it("和现在的数据目录：同一个、在里面、包含它都不行（规范路径比，符号链接也认得出来）", () => {
    const root = tmp();
    const b = base(root);
    expect(codes(checkTarget({ ...b, target: b.dataDir }))).toContain("same_as_current");
    expect(codes(checkTarget({ ...b, target: join(b.dataDir, "sub") }))).toContain("inside_current");
    expect(codes(checkTarget({ ...b, dataDir: join(root, "deep", "data"), target: join(root, "deep") }))).toContain("contains_current");
    symlinkSync(b.dataDir, join(root, "alias"));
    expect(codes(checkTarget({ ...b, target: join(root, "alias", "x") }))).toContain("inside_current");
    // 前缀相近不算
    expect(checkTarget({ ...b, target: `${b.dataDir}x` }).ok).toBe(true);
  });

  it("不在项目、worktree、允许读的目录、配置目录、拒绝读取清单里", () => {
    const root = tmp();
    for (const d of ["proj", "wt", "allowed", "config", "secret"]) mkdirSync(join(root, d));
    const deny: DenyReadEntry[] = [{ path: join(root, "secret"), kind: "dir" }];
    const b = base(root, { projects: [join(root, "proj")], worktrees: [join(root, "wt")], allowedDirs: [join(root, "allowed")], denyRead: deny });
    expect(codes(checkTarget({ ...b, target: join(root, "proj", "od") }))).toEqual(["inside_project"]);
    expect(codes(checkTarget({ ...b, target: join(root, "wt", "od") }))).toEqual(["inside_worktree"]);
    expect(codes(checkTarget({ ...b, target: join(root, "allowed", "od") }))).toEqual(["inside_allowed_dir"]);
    expect(codes(checkTarget({ ...b, target: join(root, "config", "od") }))).toEqual(["inside_config_dir"]);
    expect(codes(checkTarget({ ...b, target: join(root, "secret", "od") }))).toEqual(["inside_deny_read"]);
  });

  it("网络文件系统（NFS、SMB/CIFS、FUSE）拒绝；Windows 的 UNC 路径拒绝", () => {
    const root = tmp();
    for (const type of [0x6969, 0xff534d42, 0xfe534d42, 0x517b, 0x65735546]) {
      expect(codes(checkTarget(base(root, { platform: "linux", target: "/target", dataDir: "/data", configDir: "/config", masterKeyFile: "/config/master.key", sizes: { total: 0, parts: [], files: 0, longestRelPath: 0 }, exists: (p) => p === "/" ? "dir" : "missing", statfs: () => ({ type, bsize: 4096, bavail: 1e9 }) })))).toEqual(["network_fs"]);
    }
    expect(codes(checkTarget(base(root, { platform: "win32", target: "\\\\server\\share\\od", dataDir: "C:\\Users\\u\\.opendots", sizes: { total: 0, parts: [], files: 0, longestRelPath: 0 } })))).toEqual([
      "unc_path",
    ]);
  });

  it("剩余空间 ≥ 大小 × 1.1 + 512 MiB；大小 lstat 逐个加、硬链接按份算，按顶层分", () => {
    const root = tmp();
    const b = base(root);
    writeFileSync(join(b.dataDir, "opendots.db"), Buffer.alloc(1000));
    writeFileSync(join(b.dataDir, "opendots.db-wal"), Buffer.alloc(24));
    mkdirSync(join(b.dataDir, "outputs"));
    writeFileSync(join(b.dataDir, "outputs", "a.log"), Buffer.alloc(500));
    const sizes = measureDataDir(b.dataDir);
    expect(sizes.total).toBe(1524);
    expect(sizes.parts).toEqual([
      { name: "opendots.db", bytes: 1024 },
      { name: "outputs", bytes: 500 },
    ]);
    const need = Math.ceil(1524 * 1.1) + MIN_EXTRA_BYTES;
    const r = checkTarget({ ...b, sizes, statfs: () => ({ type: 0xef53, bsize: 1, bavail: need - 1 }) });
    expect(r).toMatchObject({ requiredBytes: need, freeBytes: need - 1 });
    expect(codes(r)).toEqual(["not_enough_space"]);
    expect(checkTarget({ ...b, sizes, statfs: () => ({ type: 0xef53, bsize: 1, bavail: need }) }).ok).toBe(true);
  });

  it("同步目录（按路径、OneDrive* 环境变量）警告", () => {
    const root = tmp();
    for (const d of ["Dropbox", "OneDrive - Corp", "Google Drive", "sync"]) mkdirSync(join(root, d));
    expect(warns(checkTarget(base(root, { target: join(root, "Dropbox", "od") })))).toEqual(["sync_folder"]);
    expect(warns(checkTarget(base(root, { target: join(root, "OneDrive - Corp", "od") })))).toEqual(["sync_folder"]);
    expect(warns(checkTarget(base(root, { target: join(root, "Google Drive", "od") })))).toEqual(["sync_folder"]);
    expect(warns(checkTarget(base(root, { target: join(root, "sync", "od"), env: { USERPROFILE: root, OneDriveCommercial: join(root, "sync") } })))).toEqual(["sync_folder"]);
  });

  it("Windows（path.win32）：长路径、不在 %USERPROFILE% 下警告；不分大小写比", () => {
    const sizes = { total: 0, parts: [], files: 0, longestRelPath: 240 };
    const win = (target: string, over: Partial<CheckInput> = {}) =>
      checkTarget({
        target,
        dataDir: "C:\\Users\\U\\.opendots",
        source: "default",
        projects: ["C:\\Code\\Proj"],
        worktrees: [],
        allowedDirs: [],
        configDir: "C:\\Users\\U\\AppData\\Roaming\\OpenDots",
        masterKeyFile: "C:\\Users\\U\\AppData\\Roaming\\OpenDots\\master.key",
        denyRead: [],
        env: { USERPROFILE: "C:\\Users\\U" },
        platform: "win32",
        sizes,
        exists: (p) => (/^c:\\users\\u$|^c:\\$|^d:\\$|^c:\\code$|^c:\\users$/i.test(p) ? "dir" : "missing"),
        statfs: () => ({ type: 0, bsize: 4096, bavail: 1e9 }),
        access: () => undefined,
        ...over,
      });
    expect(warns(win("C:\\Users\\U\\od"))).toEqual([]);
    expect(warns(win("C:\\Users\\U\\a-much-longer-folder-name"))).toEqual(["long_path"]);
    expect(warns(win("D:\\od"))).toEqual(["outside_profile"]);
    expect(codes(win("c:\\users\\u\\.OPENDOTS"))).toContain("same_as_current");
    expect(codes(win("c:\\code\\proj\\x", { exists: (p) => (/^c:\\code\\proj$/i.test(p) ? "dir" : "missing") }))).toContain("inside_project");
    expect(codes(win("od"))).toEqual(["not_absolute"]);
  });

  it("数据目录是用环境变量指定的：提醒搬完改环境变量", () => {
    const root = tmp();
    expect(warns(checkTarget(base(root, { source: "env" })))).toEqual(["env_source"]);
  });
});
