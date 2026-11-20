// SPDX-License-Identifier: GPL-3.0-or-later
// `node app/server.mjs --version`（m6-spec 3.2 第 7 步的自检，构建脚本 build.ts 跑它核对版本号）：只打印版本号一行
// （和 version.ts 的 VERSION 一样，比如 `0.1.0`），以 0 退出；不起服务、不定数据目录、不读写任何文件。
// main.ts 紧跟在 control/early.ts 后面引入它：ES 模块按引入顺序执行，这里退出时 main.ts 的模块顶层（定数据目录、打 console）
// 和 app.ts 那一串模块的顶层代码都还没跑。所以这个文件只引用 ../version.ts、../control/early.ts 的常量和 Node 内置模块
// （理由同 control/early.ts）。
// 带了 --control-stdio 时不认 --version、照常启动：那时 stdout 只走协议，early.ts 已经发了 hello（版本就在里面），
// 再打一行裸的版本号、不发 bye 就退出会破坏协议（托盘也不会这样起服务）。
import { writeSync } from "node:fs";
import { CONTROL_STDIO_FLAG } from "../control/early.ts";
import { VERSION } from "../version.ts";

export const VERSION_FLAG = "--version";

/**
 * 服务自己的参数（process.argv 第 3 个起）里有没有 --version，而且不是控制模式（参数里没有 --control-stdio，
 * 和 early.ts 的判断一样看整个 argv）。node 自己的参数在 execArgv 里，不在这里。
 */
export function wantsVersion(argv: readonly string[]): boolean {
  return argv.slice(2).includes(VERSION_FLAG) && !argv.includes(CONTROL_STDIO_FLAG);
}

if (wantsVersion(process.argv)) {
  // 同步写：马上就要 process.exit，异步的 stdout 在管道上可能来不及写出去。
  writeSync(1, `${VERSION}\n`);
  process.exit(0);
}
