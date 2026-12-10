// SPDX-License-Identifier: GPL-3.0-or-later
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentTmpDir, cleanupTmpOnStart, ensureDir, removeDir, runTmpDir, tmpName } from "./tmp.ts";

describe("私有临时目录（D-170）", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "od-tmp-"));
  });
  afterEach(() => {
    // 用例里可能留下只读目录：先改回来再删。
    try {
      chmodSync(join(root, "runs", "x", "ro"), 0o700);
    } catch {
      // 没有就算了
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("只给工作区可写的 Agent；Windows 上都不用；目录名是编号的短哈希", () => {
    const name = tmpName("ag_01a1de6f-52d4-7000-94cc-f0b61187ba87");
    expect(name).toMatch(/^[0-9a-f]{12}$/);
    expect(agentTmpDir("/d/tmp", "linux", "ag_01a1de6f-52d4-7000-94cc-f0b61187ba87", "workspace_write")).toBe(join("/d/tmp", "agents", name));
    expect(agentTmpDir("/d/tmp", "darwin", "ag_1", "workspace_write")).toBe(join("/d/tmp", "agents", tmpName("ag_1")));
    expect(agentTmpDir("/d/tmp", "linux", "ag_1", "read_only")).toBeNull();
    expect(agentTmpDir("/d/tmp", "linux", "ag_1", "full_access")).toBeNull();
    expect(agentTmpDir("/d/tmp", "win32", "ag_1", "workspace_write")).toBeNull();
    expect(runTmpDir("/d/tmp", "linux", "chk_1-init", 2)).toBe(join("/d/tmp", "runs", tmpName("chk_1-init#2")));
    expect(runTmpDir("/d/tmp", "linux", "chk_1", 0)).not.toBe(runTmpDir("/d/tmp", "linux", "chk_1", 1));
    expect(runTmpDir("/d/tmp", "win32", "chk_1", 0)).toBeNull();
    // 编号里有路径字符也拼不出别的路径。
    expect(agentTmpDir("/d/tmp", "linux", "../../etc", "workspace_write")).toBe(join("/d/tmp", "agents", tmpName("../../etc")));
  });

  it("建目录只有自己能进；删除不存在的目录不报错", async () => {
    const d = join(root, "agents", "a");
    await ensureDir(d);
    await ensureDir(d);
    expect(existsSync(d)).toBe(true);
    await removeDir(d);
    await removeDir(d);
    expect(existsSync(d)).toBe(false);
  });

  it("命令留下只读的目录也删得掉；不跟随里面的符号链接", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "x");
    chmodSync(outside, 0o555);
    const { statSync } = await import("node:fs");
    const outsideMode = statSync(outside).mode & 0o777;
    const d = join(root, "runs", "x");
    mkdirSync(join(d, "ro", "deep"), { recursive: true });
    writeFileSync(join(d, "ro", "deep", "f"), "x");
    symlinkSync(outside, join(d, "ro", "link"));
    chmodSync(join(d, "ro", "deep"), 0o555);
    chmodSync(join(d, "ro"), 0o555);
    await removeDir(d);
    expect(existsSync(d)).toBe(false);
    expect(existsSync(join(outside, "keep"))).toBe(true);
    // 符号链接指向的目录权限没被改动。
    expect(statSync(outside).mode & 0o777).toBe(outsideMode);
    chmodSync(outside, 0o700);
  });

  it("启动清理：runs/ 全删；agents/ 只留还要用的；没有目录时什么都不做", async () => {
    await cleanupTmpOnStart(join(root, "none"), ["ag_keep"]);
    mkdirSync(join(root, "runs", "abc"), { recursive: true });
    writeFileSync(join(root, "runs", "abc", "f"), "x");
    for (const name of [tmpName("ag_keep"), tmpName("ag_gone"), "stray"]) {
      mkdirSync(join(root, "agents", name), { recursive: true });
      writeFileSync(join(root, "agents", name, "f"), "x");
    }
    const errors: string[] = [];
    await cleanupTmpOnStart(root, ["ag_keep", "ag_other"], (dir) => errors.push(dir));
    expect(errors).toEqual([]);
    expect(existsSync(join(root, "runs"))).toBe(false);
    expect(existsSync(join(root, "agents", tmpName("ag_keep"), "f"))).toBe(true);
    expect(existsSync(join(root, "agents", tmpName("ag_gone")))).toBe(false);
    expect(existsSync(join(root, "agents", "stray"))).toBe(false);
  });
});
