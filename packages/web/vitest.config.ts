// SPDX-License-Identifier: GPL-3.0-or-later
// 网页包的单元测试测纯逻辑和服务端静态渲染，跑在 node 环境里。
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "node",
  },
});
