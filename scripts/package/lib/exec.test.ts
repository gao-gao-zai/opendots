// SPDX-License-Identifier: GPL-3.0-or-later
// lib/exec.ts：工具链环境文件从哪来（没有默认位置）、没给时的报错、文件里的 WINEPREFIX，runInToolchain 拼的 bash 脚本
// （source env.sh 之后再 export、unset）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requireToolchainEnv, TOOLCHAIN_ENV_EXAMPLE, TOOLCHAIN_README, toolchainEnvFromEnv, toolchainEnvProblem, toolchainScript, toolchainWinePrefix } from "./exec.ts";
import { WINE_UNSET_ENV } from "./inno.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

describe("toolchainEnvFromEnv", () => {
  it("只认 OPENDOTS_TOOLCHAIN_ENV，没设、空的都是 null（没有默认位置），相对路径按当前目录算", () => {
    expect(toolchainEnvFromEnv({ OPENDOTS_TOOLCHAIN_ENV: "/x/env.sh" })).toBe(resolve("/x/env.sh"));
    expect(toolchainEnvFromEnv({})).toBeNull();
    expect(toolchainEnvFromEnv({ OPENDOTS_TOOLCHAIN_ENV: "" })).toBeNull();
    expect(toolchainEnvFromEnv({ OPENDOTS_TOOLCHAIN_ENV: "t/env.sh" })).toBe(resolve("t/env.sh"));
  });
});

describe("toolchainEnvProblem、requireToolchainEnv", () => {
  it("没给：说怎么配、指向样例；给了不在：说哪个文件；在：没问题", () => {
    const dir = mkdtempSync(join(tmpdir(), "od-exec-test-"));
    try {
      const none = toolchainEnvProblem(null, "在 Linux 上出 Windows 包");
      expect(none).toBe(
        "在 Linux 上出 Windows 包要 mono、wine 的环境文件：用 --toolchain-env <文件> 或环境变量 OPENDOTS_TOOLCHAIN_ENV 指定，没有默认位置。" +
          "照 scripts/package/windows/toolchain-env.example.sh 写一份（要装什么见 scripts/package/windows/README.md）",
      );
      expect(() => requireToolchainEnv(null, "编 odjob.exe")).toThrow(/^编 odjob\.exe要 mono、wine 的环境文件：用 --toolchain-env <文件> 或环境变量 OPENDOTS_TOOLCHAIN_ENV 指定/);
      const missing = join(dir, "no-such-env.sh");
      expect(toolchainEnvProblem(missing, "x")).toContain(`找不到 mono、wine 的环境文件 ${missing}`);
      expect(() => requireToolchainEnv(missing, "x")).toThrow(/找不到 mono、wine 的环境文件/);
      const envSh = join(dir, "env.sh");
      writeFileSync(envSh, "export WINEPREFIX=/p\n");
      expect(toolchainEnvProblem(envSh, "x")).toBeNull();
      expect(requireToolchainEnv(envSh, "x")).toBe(envSh);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("报错里指的样例和说明都在仓库里", () => {
    expect(existsSync(join(REPO, TOOLCHAIN_ENV_EXAMPLE))).toBe(true);
    expect(existsSync(join(REPO, TOOLCHAIN_README))).toBe(true);
  });
});

describe("toolchainWinePrefix", () => {
  it.skipIf(process.platform === "win32")("source 以后的 WINEPREFIX；没设、source 失败时为 null；env.sh 自己的输出不算进去", () => {
    const dir = mkdtempSync(join(tmpdir(), "od-exec-test-"));
    try {
      const base = { PATH: "/usr/bin:/bin" };
      const set = join(dir, "set.sh");
      writeFileSync(set, 'echo noise; echo noise >&2; T=/tc; export WINEPREFIX="$T/wine it\'s"\n');
      expect(toolchainWinePrefix(set, base)).toBe("/tc/wine it's");
      const unset = join(dir, "unset.sh");
      writeFileSync(unset, "export WINEARCH=win64\n");
      expect(toolchainWinePrefix(unset, { ...base, WINEPREFIX: "" })).toBeNull();
      const bad = join(dir, "bad.sh");
      writeFileSync(bad, "export WINEPREFIX=/p\nfalse\n");
      expect(toolchainWinePrefix(bad, base)).toBeNull();
      expect(toolchainWinePrefix(join(dir, "none.sh"), base)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("样例文件里的 WINEPREFIX 是占位值，source 得通", () => {
    expect(toolchainWinePrefix(join(REPO, TOOLCHAIN_ENV_EXAMPLE), { PATH: "/usr/bin:/bin" })).toBe("/path/to/opendots-toolchain/wine");
  });
});

describe("toolchainScript", () => {
  it("source 以后 export、unset，再 exec；值里的单引号转义；变量名不对就抛错", () => {
    expect(toolchainScript("/t/env.sh", { WINEPREFIX: "/p/it's" }, ["TMPDIR"])).toBe(`. '/t/env.sh' && export WINEPREFIX='/p/it'\\''s'; unset TMPDIR; exec "$@"`);
    expect(() => toolchainScript("/t/env.sh", { "A;B": "x" }, [])).toThrow(/环境变量名不对/);
    expect(() => toolchainScript("/t/env.sh", {}, ["$(x)"])).toThrow(/环境变量名不对/);
  });

  it.skipIf(process.platform === "win32")("真跑一次：env.sh 设的 TMPDIR 也被去掉，extraEnv 盖过 env.sh", () => {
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
