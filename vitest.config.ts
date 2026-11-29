// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "packages/*/test/**/*.test.ts", "scripts/**/*.test.ts"],
    exclude: ["**/node_modules/**", "packages/web/**"],
    testTimeout: 30_000,
    pool: "forks",
    // 测试不碰真的主目录：HOME 换成临时目录，git 不读真的全局、系统配置（packages/testkit/src/test-home.ts）；
    // 每个测试文件跑完停掉它建的 systemd 单元（packages/testkit/src/vitest-systemd-units.ts）
    setupFiles: ["packages/testkit/src/vitest-isolate-home.ts", "packages/testkit/src/vitest-systemd-units.ts"],
    // 开跑前打一次 SSH 服务器上的助手 remote-helper.mjs（m7-spec 15.1；来源没变时命中缓存），见那个文件开头
    globalSetup: ["packages/testkit/src/vitest-global-setup.ts"],
  },
});
