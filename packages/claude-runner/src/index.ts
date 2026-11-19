// SPDX-License-Identifier: MIT
// Claude 独立进程（m4-spec 5.1、5.3）：单独的 Node 程序，运行时从数据目录动态 import() Claude Agent SDK。
// 只依赖 Node 内置模块和动态加载的 SDK，不引入任何 GPL 代码。入口是 main.ts：`node main.ts --sdk <SDK 入口>`。
import { fileURLToPath } from "node:url";

export * from "./protocol.ts";
export { RUNNER_VERSION } from "./runner.ts";

// 给 testkit 的假 runner 用的纯函数（m5-spec 12.1）：照真的 runner 校验 Dot 的参数、拼 query 参数、核对 init、拼消息，
// 这样假 runner 记下的东西就是真的拼法。都不碰 SDK。
export { validateDotOpen, validateOneshot } from "./runner.ts";
export { buildDotQueryOptions, buildOneshotOptions, checkDotInit, type InitCheckFailure } from "./options.ts";
export { composedUserMessage, plainUserMessage, steerUserMessage } from "./messages.ts";
export type { SdkMessage, SdkOptions, SdkUserMessageIn } from "./sdk-types.ts";

/** runner 的入口文件（核心用 `node <它> --sdk <SDK 入口>` 启动，m4-spec 5.3）。 */
export const CLAUDE_RUNNER_ENTRY: string = fileURLToPath(new URL("./main.ts", import.meta.url));

// 直接跑这个文件（`node index.ts --sdk …`）时等同于跑 main.ts；当库 import 时什么都不做。
if (import.meta.main) await import("./main.ts");
