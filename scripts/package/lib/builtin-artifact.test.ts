// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { toolHostForeignFindings } from "../../../packages/builtin-toolhost/scripts/build-lib.ts";
import type { BundleManifest } from "./manifest.ts";

const root = "/repo";
const manifest = (...sources: string[]): BundleManifest => ({ artifact: "builtin-toolhost.mjs", sources, lineSources: [] });
describe("轻量助手发布宿主来源审计", () => {
  it("只允许自身、进程生命周期模块和固定 ignore 解析器，外部导入只允许 Node 内置模块", () => {
    expect(toolHostForeignFindings(manifest(root + "/packages/builtin-toolhost/src/main.ts", root + "/packages/server/src/process/windows.ts"), 'import fs from "node:fs";', root)).toEqual([]);
    for (const source of ["/node_modules/ignore/index.js", "/node_modules/.pnpm/ignore@5.3.2/node_modules/ignore/index.js", "/node_modules/.pnpm/ignore@5.3.2/node_modules/ignore/legacy.js"]) {
      expect(toolHostForeignFindings(manifest(root + source), "", root)).toEqual([]);
    }
    for (const source of ["/packages/server/src/app.ts", "/packages/server/src/runtime/vault.ts", "/node_modules/provider/index.js", "/node_modules/.pnpm/ignore@9.0.0/node_modules/ignore/index.js", "/node_modules/other/ignore/index.js", "/node_modules/ignore/credential.js"]) {
      expect(toolHostForeignFindings(manifest(root + source), "", root)).toHaveLength(1);
    }
    for (const specifier of ["provider-sdk", "./shared.mjs", "node:invented"]) {
      expect(toolHostForeignFindings(manifest(), 'import x from "' + specifier + '";', root)).toHaveLength(1);
    }
  });
});
