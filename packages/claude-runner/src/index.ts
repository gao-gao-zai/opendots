// SPDX-License-Identifier: MIT
// Claude 独立进程（m4-spec 5.1、5.3）：单独的 Node 程序，运行时从数据目录动态 import() Claude Agent SDK。
// 只依赖 Node 内置模块和动态加载的 SDK，不引入任何 GPL 代码。入口是 main.ts：`node main.ts --sdk <SDK 入口>`。
//
// 这个文件只当库用，被 import 时什么都不跑（m6-spec 4.2）：它会被打进后台服务（server.mjs），以前末尾的
// `if (import.meta.main) await import("./main.ts")` 打包后在服务进程里成立，runner 的 main 接管了服务的 console 和 stdin，
// 关掉 stdin 服务就不收尾地退出（m6-checks F2 第 5 条）。runner 只从 main.ts 起；入口文件在源码里的位置见 ./entry.ts。

export * from "./protocol.ts";
export { RUNNER_VERSION } from "./runner.ts";

// 给 testkit 的假 runner 用的纯函数（m5-spec 12.1）：照真的 runner 校验 Dot 的参数、拼 query 参数、核对 init、拼消息，
// 这样假 runner 记下的东西就是真的拼法。都不碰 SDK。
export { validateDotOpen, validateOneshot } from "./runner.ts";
export { buildDotQueryOptions, buildOneshotOptions, checkDotInit, type InitCheckFailure } from "./options.ts";
export { composedUserMessage, plainUserMessage, steerUserMessage } from "./messages.ts";
export type { SdkMessage, SdkOptions, SdkUserMessageIn } from "./sdk-types.ts";
