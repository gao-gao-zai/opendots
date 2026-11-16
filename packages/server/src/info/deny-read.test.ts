// SPDX-License-Identifier: GPL-3.0-or-later
// <数据目录>/info/ 进了 Codex Agent 的拒绝读取列表（m2-spec 4.8），和任务文件写的位置是同一个目录。
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolvePaths } from "../runtime/basics.ts";
import { denyReadEntries } from "../runtime/env.ts";
import { infoRootDir } from "./files.ts";

it("拒绝读取列表里有 <数据目录>/info（目录），就是信息搜集写文件的地方", () => {
  const paths = resolvePaths(join("/x", "data"), join("/x", "keys", "master.key"));
  const entries = denyReadEntries({ paths, home: join("/x", "home"), codexHome: null });
  expect(entries).toContainEqual({ path: join("/x", "data", "info"), kind: "dir" });
  expect(infoRootDir(paths.dataDir)).toBe(join("/x", "data", "info"));
  // worktree 仍然不在列表里（Agent 要在里面干活）
  expect(entries.some((e) => e.path === paths.worktreesDir)).toBe(false);
});
