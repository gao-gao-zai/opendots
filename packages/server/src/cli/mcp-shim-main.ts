// SPDX-License-Identifier: GPL-3.0-or-later
// 小程序 opendots-mcp 的入口（m6-spec 3.2 第 3 步、m6-checks F13）：无条件运行，不判断"是不是主模块"。
// 开发时 `node packages/server/src/cli/mcp-shim-main.ts …`；打包时 tsdown 以它为入口打成 app/opendots-mcp.mjs。
// 脚本路径取这个入口自己的（Node 跑主模块时解析了链接，是真实路径）：pair 打印的命令照它拼，经符号链接跑也一样。
import { fileURLToPath } from "node:url";
import { processIo, runShim } from "./mcp-shim.ts";

void runShim(processIo(fileURLToPath(import.meta.url))).then((code) => {
  process.exitCode = code;
});
