// SPDX-License-Identifier: GPL-3.0-or-later
// 网页包的单元测试只测纯逻辑（信封解析、事件到缓存的映射等），跑在 node 环境里。
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
