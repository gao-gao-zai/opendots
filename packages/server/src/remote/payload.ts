// SPDX-License-Identifier: GPL-3.0-or-later
// 每次连接要传到服务器上的两个文件（m7-spec 3.5、8.2）：remote-helper.mjs，和 claude-runner.mjs（有打包好的才传）。
// 打包版都在 app/ 下；从源码跑时助手要先 `pnpm -F @opendots/remote-helper build`，runner 没有打包好的单文件，不传
// （服务器上的 Claude 起不来，助手回 runner_mismatch）。找不到助手时把这一步写进报错（审查 EDGE-2）。
import { readFile } from "node:fs/promises";
import type { InstallPayload } from "./bootstrap.ts";

/** 从源码跑时缺助手的提示。 */
export const DEV_HELPER_BUILD_HINT = "从源码跑时先运行 pnpm -F @opendots/remote-helper build（dist/ 不在仓库里）";

export async function loadRemotePayload(o: {
  helperFile: string;
  /** 为 null 不传 runner。 */
  runnerFile: string | null;
  /** 是不是从源码跑的（layout 的 appDir 为 null）。 */
  fromSource: boolean;
  read?: (file: string) => Promise<Buffer>;
}): Promise<InstallPayload> {
  const read = o.read ?? ((f: string) => readFile(f));
  let helper: Buffer;
  try {
    helper = await read(o.helperFile);
  } catch (e) {
    if (o.fromSource && (e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${o.helperFile} 不存在：${DEV_HELPER_BUILD_HINT}`);
    throw e;
  }
  return { helper, runner: o.runnerFile === null ? null : await read(o.runnerFile) };
}
