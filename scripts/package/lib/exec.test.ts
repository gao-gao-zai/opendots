// SPDX-License-Identifier: GPL-3.0-or-later
// lib/exec.ts：工具链环境的默认位置、runInToolchain 拼的 bash 脚本（source env.sh 之后再 export、unset）。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_TOOLCHAIN_ENV, defaultToolchainEnv, toolchainScript } from "./exec.ts";
import { WINE_UNSET_ENV } from "./inno.ts";

describe("defaultToolchainEnv", () => {
  it("OPENDOTS_TOOLCHAIN_ENV 优先，没有就是默认位置", () => {
    expect(defaultToolchainEnv({ OPENDOTS_TOOLCHAIN_ENV: "/x/env.sh" })).toBe("/x/env.sh");
    expect(defaultToolchainEnv({})).toBe(DEFAULT_TOOLCHAIN_ENV);
  });
});

describe("toolchainScript", () => {
  it("source 以后 export、unset，再 exec；值里的单引号转义；变量名不对就抛错", () => {
    expect(toolchainScript("/t/env.sh", { WINEPREFIX: "/p/it's" }, ["TMPDIR"])).toBe(`. '/t/env.sh' && export WINEPREFIX='/p/it'\\''s'; unset TMPDIR; exec "$@"`);
    expect(() => toolchainScript("/t/env.sh", { "A;B": "x" }, [])).toThrow(/环境变量名不对/);
    expect(() => toolchainScript("/t/env.sh", {}, ["$(x)"])).toThrow(/环境变量名不对/);
  });

  it("真跑一次：env.sh 设的 TMPDIR 也被去掉，extraEnv 盖过 env.sh", () => {
    const dir = mkdtempSync(join(tmpdir(), "od-exec-test-"));
    try {
      const envSh = join(dir, "env.sh");
      writeFileSync(envSh, "export TMPDIR=/from-env-sh FOO=env-sh\n");
      const script = toolchainScript(envSh, { FOO: "extra" }, WINE_UNSET_ENV);
      const r = spawnSync("bash", ["-c", script, "bash", "sh", "-c", 'printf "%s|%s" "${TMPDIR-unset}" "$FOO"'], { env: { PATH: "/usr/bin:/bin", TMPDIR: "/from-caller" }, encoding: "utf8" });
      expect(r.stdout).toBe("unset|extra");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
