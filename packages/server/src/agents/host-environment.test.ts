// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, readFile, writeFile, rm, mkdir, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanHostEnvironment, hostEnvironmentPaths, inspectHostEnvironment, prepareHostEnvironment, validateHostEnvironment } from "./host-environment.ts";

const roots: string[] = [];
async function root() { const dir = await mkdtemp(join(tmpdir(), "od-host-env-")); roots.push(dir); return dir; }
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe("电脑任务持久工作环境", () => {
  it("准备可重试且不覆盖文件；代数和进程重启无关，检查返回占用", async () => {
    const data = await root();
    const paths = await prepareHostEnvironment(data, "ag_test", 1);
    await writeFile(join(paths.outputDir, "result.csv"), "a,b\n1,2\n");
    expect(await prepareHostEnvironment(data, "ag_test", 1)).toEqual(paths);
    expect(await readFile(join(paths.outputDir, "result.csv"), "utf8")).toBe("a,b\n1,2\n");
    expect(await inspectHostEnvironment(data, "ag_test", 1)).toMatchObject({ state: "ready", environmentGeneration: 1, error: null });
    expect((await inspectHostEnvironment(data, "ag_test", 1)).bytes).toBeGreaterThan(8);
    expect(paths.cwd).not.toContain(join("agents", ""));
  });

  it("空目录/标记已写入但子目录未完成的准备可继续；缺失的ready目录不被校验器重建", async () => {
    const data = await root();
    const paths = hostEnvironmentPaths(data, "ag_test", 1);
    await mkdir(paths.root, { recursive: true });
    await writeFile(join(paths.root, ".owner-1234.tmp"), '{"version":'); // 原子归属标记尚未发布时崩溃。
    await prepareHostEnvironment(data, "ag_test", 1);
    await rm(paths.outputDir, { recursive: true });
    await expect(validateHostEnvironment(data, "ag_test", 1)).rejects.toThrow("丢失");
    expect((await inspectHostEnvironment(data, "ag_test", 1)).state).toBe("missing");
    await prepareHostEnvironment(data, "ag_test", 1);
    await expect(validateHostEnvironment(data, "ag_test", 1)).resolves.toEqual(paths);
  });

  it("归属、代数或未登记文件不一致时拒绝准备和清理", async () => {
    const data = await root();
    const paths = await prepareHostEnvironment(data, "ag_test", 1);
    await writeFile(paths.ownerFile, JSON.stringify({ version: 1, agentId: "ag_someone_else", environmentGeneration: 1 }));
    await expect(prepareHostEnvironment(data, "ag_test", 1)).rejects.toThrow("归属");
    await expect(cleanHostEnvironment(data, "ag_test", 1)).rejects.toThrow("归属");
    await writeFile(paths.ownerFile, JSON.stringify({ version: 1, agentId: "ag_test", environmentGeneration: 2 }));
    await expect(validateHostEnvironment(data, "ag_test", 1)).rejects.toThrow("代数");
    await unlink(paths.ownerFile);
    await expect(prepareHostEnvironment(data, "ag_test", 1)).rejects.toThrow("缺少归属");
  });

  it("旧代清理/重试只删除旧代，保留新环境与父目录", async () => {
    const data = await root();
    const old = await prepareHostEnvironment(data, "ag_test", 1);
    const current = await prepareHostEnvironment(data, "ag_test", 2);
    await writeFile(join(current.cwd, "keep.txt"), "keep");
    await cleanHostEnvironment(data, "ag_test", 1);
    await cleanHostEnvironment(data, "ag_test", 1);
    expect(await readFile(join(current.cwd, "keep.txt"), "utf8")).toBe("keep");
    await expect(validateHostEnvironment(data, "ag_test", 2)).resolves.toEqual(current);
    expect((await inspectHostEnvironment(data, "ag_test", 1)).state).toBe("missing");
    await mkdir(old.root);
    await cleanHostEnvironment(data, "ag_test", 1); // 删完标记、尚未删除空根目录时崩溃。
  });

  it("拒绝父级、工作目录和树内链接，不触及链接外的文件", async () => {
    const data = await root();
    const outside = await root();
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, join(data, "host-work"), "junction");
    await expect(prepareHostEnvironment(data, "ag_test", 1)).rejects.toThrow("链接");
    await unlink(join(data, "host-work"));
    const paths = await prepareHostEnvironment(data, "ag_test", 1);
    await rm(paths.cwd, { recursive: true });
    await symlink(outside, paths.cwd, "junction");
    await expect(validateHostEnvironment(data, "ag_test", 1)).rejects.toThrow("链接");
    await expect(cleanHostEnvironment(data, "ag_test", 1)).rejects.toThrow("链接");
    await unlink(paths.cwd);
    await mkdir(paths.cwd);
    await symlink(outside, join(paths.cwd, "linked"), "junction");
    await expect(cleanHostEnvironment(data, "ag_test", 1)).rejects.toThrow("链接");
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });
});
