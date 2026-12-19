// SPDX-License-Identifier: GPL-3.0-or-later
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";

const at = (file: string): string => fileURLToPath(new URL(file, import.meta.url));
export default defineConfig({
  cwd: at("../../"), entry: { "windows-mxc-broker": at("../../packages/server/src/builtin/windows-mxc-broker-main.ts") },
  outDir: process.env.OPENDOTS_MXC_BROKER_OUT ?? at("../../packages/server/dist"),
  format: "esm", platform: "node", target: "node24.15", fixedExtension: true, sourcemap: true,
  minify: false, dts: false, clean: false, shims: false, publint: false, attw: false, exports: false, report: false,
  banner: "/*! OpenDots Windows MXC broker — Copyright (C) 2026 gao-gao-zai — SPDX-License-Identifier: GPL-3.0-or-later. */",
  deps: { alwaysBundle: () => false, neverBundle: ["@microsoft/mxc-sdk", "@microsoft/mxc-sdk/v1"], onlyBundle: false },
  outputOptions: { codeSplitting: false },
});
