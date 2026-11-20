// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道最先建好的那一段（m6-spec 4.5）：main.ts 第一个 import 它，在 main.ts 的模块顶层定数据目录（会打 console）之前跑。
// 带 --control-stdio 时：先把 console 改走 stderr、建好协议的写出（stdout 只走协议，一行一个 JSON），立刻发服务的 hello，
// 然后 main.ts 才往下定数据目录；不带时什么都不做，终端里的行为和现在完全一样（不变量 12）。
//
// 这个文件只能引用 ../version.ts（运行时）：它要比其他模块（含 zod、contracts）的顶层代码先跑。
// 协议的类型可以 `import type`（类型擦除后不留引用），比如 contracts 的 ServiceMessage。
//
// 骨架：只留入口，什么都不做。TODO(C 块)：
//   - 看 process.argv 里有没有 CONTROL_STDIO_FLAG；有就把 console.log/info/warn/debug 改走 stderr（照 claude-runner 的 main.ts:11-14），
//     建好 stdout 的写出（吞掉 EPIPE，照 EOF 关闭），发 hello {v: CONTROL_PROTOCOL_VERSION, version: VERSION, pid, node}；
//   - 导出给 main.ts 用的控制通道对象（发 fatal、bye、state 等），没带参数时为 null。
//   - CONTROL_PROTOCOL_VERSION 在 contracts 的 control.ts 里；这里不能运行时引用 contracts，要么写成字面量 1 加单测核对，要么另想办法。

/** 托盘启动服务时带的参数（m6-spec 4.5）。 */
export const CONTROL_STDIO_FLAG = "--control-stdio";

/** 控制通道。骨架恒为 null（没有控制通道，照终端的做法走）；C 块在带 --control-stdio 时建好它。 */
export const earlyControl: null = null;
