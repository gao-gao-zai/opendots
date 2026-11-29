// SPDX-License-Identifier: GPL-3.0-or-later
// fs.list（m7-spec 3.6 的表、8.4）：只读，只列一层名字（最多 1000 个）。本机拿它现列拒绝读取清单里的
// CODEX_HOME 下的 sqlite 文件（照 D-312）和 clients/ 下别的实例。不跟随最后一段的符号链接（lstat）。
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { OpError } from "../protocol/rpc.ts";
import { FS_ERROR, FS_LIST_MAX, type FsListResult, fsListParamsSchema, RPC_ERROR } from "../protocol/schema.ts";

function typeOf(d: Dirent): FsListResult["entries"][number]["type"] {
  if (d.isFile()) return "file";
  if (d.isDirectory()) return "dir";
  if (d.isSymbolicLink()) return "symlink";
  return "other";
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function fsList(raw: unknown): Promise<FsListResult> {
  const parsed = fsListParamsSchema.safeParse(raw);
  if (!parsed.success) throw new OpError(RPC_ERROR.badParams, "fs.list 的参数不合格");
  const { path } = parsed.data;
  let isDir: boolean;
  try {
    isDir = (await lstat(path)).isDirectory();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new OpError(FS_ERROR.notFound, `${path} 不存在`);
    throw new OpError(RPC_ERROR.failed, errText(e));
  }
  if (!isDir) throw new OpError(FS_ERROR.notDir, `${path} 不是目录`);
  let dirents: Dirent[];
  try {
    dirents = await readdir(path, { withFileTypes: true });
  } catch (e) {
    throw new OpError(RPC_ERROR.failed, errText(e));
  }
  // 名字里有斜杠、反斜杠、NUL 的不报（schema 不收）；按名字排序取前 1000 个
  const ok = dirents
    .filter((d) => d.name.length > 0 && d.name.length <= 255 && !/[/\\\0]/.test(d.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries: ok.slice(0, FS_LIST_MAX).map((d) => ({ name: d.name, type: typeOf(d) })), truncated: ok.length > FS_LIST_MAX };
}
