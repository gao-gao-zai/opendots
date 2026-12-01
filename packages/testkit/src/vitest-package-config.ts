// SPDX-License-Identifier: GPL-3.0-or-later
// 在某个包的目录里直接跑 vitest（pnpm -C packages/server vitest run …）时，根目录的 vitest.config.ts 不生效：
// HOME 不换成临时目录，测试里起的 git、codex sandbox 会读写真的 ~/.codex、~/.gitconfig。
// 每个有测试的包都放一个 vitest.config.ts，用这里拼出的配置：setupFiles、globalSetup、超时、进程池和根配置一样，
// 只收本包的测试文件。根配置改了这几项时这里跟着改（vitest-package-config.test.ts 核对两边一致）。
import { fileURLToPath } from "node:url";
import { defineConfig, type ViteUserConfig } from "vitest/config";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export const SHARED_SETUP_FILES = [here("./vitest-isolate-home.ts"), here("./vitest-systemd-units.ts")];
export const SHARED_GLOBAL_SETUP = [here("./vitest-global-setup.ts")];

export function packageVitestConfig(): ViteUserConfig {
  return defineConfig({
    test: {
      include: ["src/**/*.test.ts", "test/**/*.test.ts"],
      exclude: ["**/node_modules/**"],
      testTimeout: 30_000,
      pool: "forks",
      setupFiles: SHARED_SETUP_FILES,
      globalSetup: SHARED_GLOBAL_SETUP,
    },
  });
}
