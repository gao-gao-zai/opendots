// SPDX-License-Identifier: GPL-3.0-or-later
// 把助手打成一个单文件 remote-helper.mjs（m7-spec 3.5"传过去的东西"）。做法照 scripts/package/tsdown.config.ts：
// 依赖全部打进去（只有 zod），Node 内置模块留外部，动态 import 内联（codeSplitting:false），不压缩，带 .map（扫描要用）。
//
// 用法：pnpm -F @opendots/remote-helper build（scripts/build.ts 调这里，打完扫描）。
// 输出目录取 REMOTE_HELPER_OUT，默认 packages/remote-helper/dist。
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";

const at = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));

const outDir = process.env.REMOTE_HELPER_OUT ?? at("./dist");

/** 版权行和 scripts/package/tsdown.config.ts 的 GPL_BANNER 一致（D-338）。 */
const BANNER = "/*! OpenDots remote-helper — Copyright (C) 2026 gao-gao-zai — SPDX-License-Identifier: GPL-3.0-or-later. */";

export default defineConfig({
  name: "remote-helper",
  cwd: at("../../"),
  entry: { "remote-helper": at("./src/main.ts") },
  outDir,
  format: "esm",
  platform: "node",
  // 服务器上的 Node 最低 22（3.5）
  target: "node22",
  fixedExtension: true,
  sourcemap: true,
  minify: false,
  dts: false,
  clean: false, // 输出目录里的旧产物由 scripts/build-lib.ts 按文件名删
  hash: false,
  shims: false,
  banner: BANNER,
  publint: false,
  attw: false,
  exports: false,
  report: false,
  deps: {
    alwaysBundle: () => true,
    onlyBundle: false,
  },
  outputOptions: {
    codeSplitting: false,
  },
});
