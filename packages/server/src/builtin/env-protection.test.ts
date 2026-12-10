// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Paths } from "../types.ts";
import { collectProtectedPaths } from "./env.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), "od-builtin-protect-"));
  dirs.push(base);
  const dataDir = path.join(base, "data");
  const paths: Paths = {
    dataDir, dbFile: path.join(dataDir, "opendots.db"), worktreesDir: path.join(dataDir, "worktrees"),
    outputsDir: path.join(dataDir, "outputs"), reportsDir: path.join(dataDir, "reports"),
    emptyHooksDir: path.join(dataDir, "empty-hooks"), masterKeyFile: path.join(base, "master.key"),
    logsDir: path.join(dataDir, "logs"), tmpDir: path.join(dataDir, "tmp"), memoryDir: path.join(dataDir, "memory"),
  };
  const home = path.join(base, "home");
  const root = path.join(base, "work");
  const tmpDir = path.join(paths.tmpDir, "agents", "self");
  const entryPath = path.join(base, "app", "builtin-toolhost.mjs");
  for (const d of [home, root, tmpDir, path.dirname(entryPath)]) await mkdir(d, { recursive: true });
  await writeFile(entryPath, "// synthetic host");
  return { base, paths, home, root, tmpDir, nodePath: process.execPath, entryPath, env: {}, platform: process.platform };
}

it.each([".ssh", ".aws", ".codex/sessions"])("拒绝工作区位于凭据目录 %s 内，不能通过删除拒读项放宽", async (name) => {
  const f = await fixture();
  const root = path.join(f.home, ...name.split("/"), "project");
  await mkdir(root, { recursive: true });
  await expect(collectProtectedPaths({ ...f, root })).rejects.toThrow("受保护目录");
});

it("拒绝工作区位于安装目录内及私有tmp位于凭据目录内", async () => {
  const f = await fixture();
  await expect(collectProtectedPaths({ ...f, root: path.dirname(f.entryPath), installDir: path.dirname(f.entryPath) })).rejects.toThrow("受保护目录");
  const tmpDir = path.join(f.home, ".ssh", "tmp");
  await mkdir(tmpDir, { recursive: true });
  await expect(collectProtectedPaths({ ...f, tmpDir })).rejects.toThrow("受保护目录");
});

it("真实路径别名也不能让工作区绕过凭据目录保护", async () => {
  const f = await fixture();
  const secret = path.join(f.home, ".ssh");
  await mkdir(secret);
  const alias = path.join(f.base, "alias");
  await symlink(secret, alias, process.platform === "win32" ? "junction" : "dir");
  await expect(collectProtectedPaths({ ...f, root: alias })).rejects.toThrow("受保护目录");
});

it("兄弟Agent私有tmp同时拒读拒写，当前私有tmp仍可用", async () => {
  const f = await fixture();
  const sibling = path.join(f.paths.tmpDir, "agents", "other");
  await mkdir(sibling);
  const result = await collectProtectedPaths(f);
  const canonical = await realpath(sibling);
  expect(result.sandboxDenyRead).toContain(canonical);
  expect(result.sandboxDenyWrite).toContain(canonical);
  expect(result.policyDenyRead).toContain(canonical);
  expect(result.policyDenyWrite).toContain(canonical);
  expect(result.policyDenyRead).not.toContain(await realpath(f.tmpDir));
  expect(result.policyDenyWrite).not.toContain(await realpath(f.tmpDir));
});
