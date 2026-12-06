// SPDX-License-Identifier: GPL-3.0-or-later
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";
const at = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
export default defineConfig({
  cwd: at("../../"), entry: { "builtin-toolhost": at("./src/main.ts") }, outDir: process.env.BUILTIN_TOOLHOST_OUT ?? at("./dist"),
  format: "esm", platform: "node", target: "node22", fixedExtension: true, sourcemap: true,
  minify: false, dts: false, clean: false, shims: false, publint: false, attw: false, exports: false, report: false,
  banner: "/*! OpenDots builtin-toolhost — Copyright (C) 2026 gao-gao-zai — SPDX-License-Identifier: GPL-3.0-or-later. */",
  deps: { alwaysBundle: () => true, onlyBundle: false }, outputOptions: { codeSplitting: false },
});
