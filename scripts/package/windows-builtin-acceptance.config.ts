// SPDX-License-Identifier: GPL-3.0-or-later
import { defineConfig } from "tsdown";
import { fileURLToPath } from "node:url";

const at = (file: string): string => fileURLToPath(new URL(file, import.meta.url));
export default defineConfig({
  cwd: at("../../"),
  entry: { "windows-builtin-acceptance": at("../../packages/testkit/e2e/windows-builtin-sandbox.ts") },
  outDir: at("../../packages/testkit/dist/windows-builtin-acceptance"),
  format: "esm", platform: "node", target: "node26", fixedExtension: true,
  deps: { alwaysBundle: () => true, onlyBundle: false },
  outputOptions: { codeSplitting: false }, sourcemap: true, dts: false,
});
