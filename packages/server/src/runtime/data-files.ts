// SPDX-License-Identifier: GPL-3.0-or-later
// 读数据目录里的大块内容（m7-spec 7.4）：命令完整输出、检查输出（outputs/）、汇报全文（reports/）、信息搜集的文件（info/）。
// 以前能读任意路径；记录里的路径（Item.outputFile 等）要是混进了服务器上的路径或别处的路径，就会在本机读到不该读的文件。
// 现在只读这三个目录下面的普通文件：按词法和 realpath 各核对一次（符号链接跳出去的也拒绝）。
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

/** 读不了：不在允许的目录里。code 是 EACCES（不是 ENOENT：调用方把 ENOENT 当"还没有这个文件"）。 */
export class DataFileOutsideError extends Error {
  readonly code = "EACCES";
  constructor(file: string) {
    super(`只能读数据目录里的 outputs、reports、info：${file}`);
    this.name = "DataFileOutsideError";
  }
}

function inside(root: string, p: string, api: typeof path): boolean {
  const rel = api.relative(root, p);
  return rel !== "" && !rel.startsWith("..") && !api.isAbsolute(rel);
}

/** roots：允许读的目录（绝对路径）。 */
export function createDataFileReader(roots: readonly string[], api: typeof path = path): (file: string) => Promise<string> {
  return async (file) => {
    if (!api.isAbsolute(file)) throw new DataFileOutsideError(file);
    const abs = api.resolve(file);
    const root = roots.find((r) => inside(api.resolve(r), abs, api));
    if (root === undefined) throw new DataFileOutsideError(file);
    // 文件不存在时 realpath 报 ENOENT，原样抛（调用方认 ENOENT）
    const real = await realpath(abs);
    const realRoot = await realpath(root).catch(() => api.resolve(root));
    if (!inside(realRoot, real, api)) throw new DataFileOutsideError(file);
    const st = await stat(real);
    if (!st.isFile()) throw new DataFileOutsideError(file);
    return readFile(real, "utf8");
  };
}
