// SPDX-License-Identifier: GPL-3.0-or-later
// 每个有测试的包都要有 vitest.config.ts，并且和根配置用同一组 setupFiles、globalSetup：
// 不然在包目录里直接跑 vitest 时 HOME 不隔离，测试里起的 codex sandbox、git 会碰真的主目录。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import rootConfig from "../../../vitest.config.ts";
import { SHARED_GLOBAL_SETUP, SHARED_SETUP_FILES } from "../src/vitest-package-config.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const base = (ps: readonly string[]): string[] => ps.map((p) => p.split("/").slice(-1)[0]!);

function hasTests(dir: string): boolean {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    if (e.isDirectory() ? hasTests(join(dir, e.name)) : e.name.endsWith(".test.ts")) return true;
  }
  return false;
}

describe("包目录的 vitest 配置", () => {
  it("和根配置用同一组 setupFiles、globalSetup", () => {
    expect(base(SHARED_SETUP_FILES)).toEqual(base(rootConfig.test!.setupFiles as string[]));
    expect(base(SHARED_GLOBAL_SETUP)).toEqual(base(rootConfig.test!.globalSetup as string[]));
  });

  it("每个有测试的包（网页包除外，它自己有配置、只测纯逻辑）都有 vitest.config.ts，且带上隔离主目录的 setupFiles", () => {
    const pkgs = readdirSync(join(repo, "packages")).filter((p) => p !== "web" && hasTests(join(repo, "packages", p)));
    expect(pkgs.length).toBeGreaterThan(5);
    for (const p of pkgs) {
      const f = join(repo, "packages", p, "vitest.config.ts");
      expect(existsSync(f), `${p} 没有 vitest.config.ts`).toBe(true);
      const text = readFileSync(f, "utf8");
      expect(text.includes("packageVitestConfig()") || text.includes("vitest-isolate-home.ts"), `${p} 的 vitest.config.ts 没带隔离主目录`).toBe(true);
    }
  });
});
