// SPDX-License-Identifier: MIT
// Claude 独立进程（m4-spec 5.1、5.3）：单独的 Node 程序，运行时从数据目录动态 import() Claude Agent SDK。
// 只依赖 Node 内置模块和动态加载的 SDK，不引入任何 GPL 代码。里程碑 4 骨架：先只有协议类型，程序本身由 C 块写。
export * from "./protocol.ts";

/** runner 自己的版本（initialize 的返回值里带上）。 */
export const RUNNER_VERSION = "0.1.0";
