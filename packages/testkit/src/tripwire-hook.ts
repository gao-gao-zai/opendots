// SPDX-License-Identifier: GPL-3.0-or-later
// 绊线的 --import 钩子（m7-spec 15.1）：`node --import <这个文件> <本机进程>`。
// 加载时装上绊线（tripwire.ts）。前缀两处来：
//   - OPENDOTS_TRIPWIRE_PREFIXES（按 path.delimiter 分开），起本机进程的测试给；
//   - 同一进程里 startFakeRemote 建的临时 home（自动加）。
// 只挂在本机进程上：--import 写在 execArgv 里，spawn 起的子进程（假 ssh、服务器上的助手）不带。
// 不用 NODE_OPTIONS，那样会传给子进程。
import { delimiter } from "node:path";
import { addTripwirePrefix, installTripwire } from "./tripwire.ts";

installTripwire();
for (const p of (process.env.OPENDOTS_TRIPWIRE_PREFIXES ?? "").split(delimiter)) {
  if (p.trim() !== "") addTripwirePrefix(p);
}
