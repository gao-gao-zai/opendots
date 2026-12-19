// SPDX-License-Identifier: GPL-3.0-or-later
// 用户态 Linux 中启动 Git、Node 和沙箱较慢。仅放宽测试框架的单项上限，
// 不改变业务时钟、命令超时、停止耗时断言或普通测试的默认时限。
export const sandboxTestTimeout = process.env.OPENDOTS_SLOW_SANDBOX === "1" ? 240_000 : 60_000;
