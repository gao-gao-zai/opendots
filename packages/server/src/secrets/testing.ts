// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的 Argon2 小参数（不吃 64 MiB）和放宽的参数范围。只给测试和验收脚本用：真服务用默认参数和 m5-spec 9.2 的范围。
import type { KdfLimits, KdfParams } from "./key-file.ts";

export const TEST_KDF: KdfParams = { memoryKiB: 64, passes: 1, parallelism: 1 };
export const TEST_KDF_LIMITS: KdfLimits = { memoryKiB: [8, 1048576], passes: [1, 10], parallelism: [1, 16] };
