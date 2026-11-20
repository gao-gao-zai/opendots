// SPDX-License-Identifier: MIT
// runner 的入口文件在源码里的位置（开发时、测试里用）：`node <它> --sdk <SDK 入口>`（m4-spec 5.3）。
// 单独放一个文件、只从子路径 @opendots/claude-runner/entry 导出：index.ts 会被打进后台服务（server.mjs），
// 这里的 new URL("./main.ts", import.meta.url) 打包后指到 app/main.ts，是错的，所以不能进 index.ts（m6-spec 4.2、第 13 节第 3 条）。
// 后台服务的 runner 入口由 layout 给（server 的 runtime/layout.ts：开发时是源码的 main.ts，打包后是 app/claude-runner.mjs）。
import { fileURLToPath } from "node:url";

/** runner 的入口文件（源码里的 main.ts）。 */
export const CLAUDE_RUNNER_ENTRY: string = fileURLToPath(new URL("./main.ts", import.meta.url));
