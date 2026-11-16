// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的 worker 脚本：一直分配内存，用来测 resourceLimits（内存超出上限）。
const keep: unknown[] = [];
for (;;) keep.push(Array.from({ length: 100_000 }, (_, i) => ({ i, s: `item-${i}` })));
