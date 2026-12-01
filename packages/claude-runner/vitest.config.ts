// SPDX-License-Identifier: MIT
// 在本包目录里直接跑 vitest 时也要和根配置一样先把 HOME 换成临时目录。这里只按路径引用根配置用的那几个测试辅助文件，
// 不 import 它们（本包只含 MIT 代码）；和 testkit/src/vitest-package-config.ts 保持一致（vitest-package-config.test.ts 核对）。
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    exclude: ["**/node_modules/**"],
    testTimeout: 30_000,
    pool: "forks",
    setupFiles: ["../testkit/src/vitest-isolate-home.ts", "../testkit/src/vitest-systemd-units.ts"],
    globalSetup: ["../testkit/src/vitest-global-setup.ts"],
  },
});
