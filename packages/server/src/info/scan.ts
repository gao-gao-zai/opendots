// SPDX-License-Identifier: GPL-3.0-or-later
// 按内容扫描常见的密钥格式（m2-spec 4.3 第 3 条）：spec 写的位置在这里，实现在 local/scan.ts（本地读取最先用到）。
// 用的地方：本地读取读出的内容、web 模式抓到的网页（web/fetch-tool.ts）、web 模式的问题（4.2，Dot 一侧提交前调）。
export { cleanText, PemTracker, privateKeyLines, scanSecrets, SECRET_PLACEHOLDER } from "./local/scan.ts";
