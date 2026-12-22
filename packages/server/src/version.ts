// SPDX-License-Identifier: GPL-3.0-or-later
// OpenDots 的版本号（m6-spec 3.4、4.5）：唯一来源。构建脚本读它写进 build.json、托盘的版本资源、安装程序和产物文件名；
// 发版前手动改，构建脚本不自动加一。
// 这个文件不引用任何别的模块：控制通道的 control/early.ts 是 main.ts 第一个 import 的，它只引用这里（第 4.5 节）。
// app.ts 照旧导出 VERSION（从这里再导出）。

export const VERSION = "0.2.0-dev.1";
