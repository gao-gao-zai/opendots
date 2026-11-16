// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的 worker 脚本：死循环，用来测超时 terminate。
let x = 0;
for (;;) x = (x + 1) % 1000;
