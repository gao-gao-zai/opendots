// SPDX-License-Identifier: GPL-3.0-or-later
// 0 核对（m5-spec 17.1）Codex 部分的可选测试，不在根目录的 vitest 里跑：
//   npx vitest run --config packages/testkit/e2e/m5-checks/codex/vitest.config.ts
// 没装 codex 0.169.0、或者建不了没有网络的命名空间时整组跳过（见 codex-checks.offline.test.ts）。
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

export default defineConfig({
  root: REPO_ROOT,
  test: {
    include: ["packages/testkit/e2e/m5-checks/codex/**/*.offline.test.ts"],
    exclude: ["**/node_modules/**"],
    testTimeout: 600_000,
    hookTimeout: 120_000,
    pool: "forks",
    fileParallelism: false,
  },
});
