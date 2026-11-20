// SPDX-License-Identifier: GPL-3.0-or-later
// 0 核对（m6-spec 15.1 F1、F13）用的临时入口：opendots-mcp.mjs 的入口无条件运行，不判断"是不是主模块"（m6-spec 3.2 第 3 步）。
// B 块会换成 packages/server/src/cli/mcp-shim-main.ts（一行：runShim(processIo())），到时删掉这个文件。
// processIo 照抄 S/cli/mcp-shim.ts 的同名函数（那边没导出；B 块导出它）。
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { runShim } from "../../../packages/server/src/cli/mcp-shim.ts";

void runShim({
  argv: process.argv.slice(2),
  env: process.env,
  platform: process.platform,
  home: homedir(),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  fetch: globalThis.fetch,
  nodePath: process.execPath,
  scriptPath: fileURLToPath(import.meta.url),
}).then((code) => {
  process.exitCode = code;
});
