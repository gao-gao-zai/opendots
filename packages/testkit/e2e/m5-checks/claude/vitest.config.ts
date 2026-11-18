// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5"0 核对"Claude 部分的可选测试。根目录的 vitest 配置不收 e2e 下的文件，这里单独一份：
//   pnpm exec vitest run --config packages/testkit/e2e/m5-checks/claude/vitest.config.ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  test: {
    include: ["*.offline.test.ts"],
    testTimeout: 1_800_000,
    hookTimeout: 120_000,
    pool: "forks",
    fileParallelism: false,
  },
});
