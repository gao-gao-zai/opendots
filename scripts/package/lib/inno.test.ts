// SPDX-License-Identifier: GPL-3.0-or-later
// lib/inno.ts：不给 --inno-license 时 license.txt 在哪、在不在 wine 里跑 ISCC（innoLicenseDefault、innoSetupPlan）；
// build.ts 在 Linux 上出 Windows 包没给环境文件时一开始就停（退出码 2），不跑 git、pnpm。
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { innoLicenseDefault, innoLicenseInPrefix, innoSetupPlan } from "./inno.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
/** source 环境文件之前的环境：不带这个进程的 WINEPREFIX。 */
const BASE = { PATH: "/usr/bin:/bin" };

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "od-inno-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("innoLicenseDefault：不给 --inno-license 时 license.txt 在哪", () => {
  it("给了 wine 前缀（--wineprefix 或 OPENDOTS_WINEPREFIX）：就在这个前缀的 C:\\Inno7 里，不看环境文件", () => {
    expect(innoLicenseDefault("/w/prefix", null, BASE)).toBe(join("/w/prefix", "drive_c", "Inno7", "license.txt"));
    expect(innoLicenseDefault("/w/prefix", join(dir, "no-such-env.sh"), BASE)).toBe(innoLicenseInPrefix("/w/prefix"));
  });

  it("在 Windows 上（没有环境文件）没给：要 --inno-license", () => {
    expect(() => innoLicenseDefault(undefined, null, BASE)).toThrow(
      "要 Inno 的 license.txt：用 --inno-license <文件> 给出（build-windows.ps1 给的是 ISCC.exe 旁边的 license.txt）",
    );
    // 空串算没给
    expect(() => innoLicenseDefault("", null, BASE)).toThrow(/^要 Inno 的 license\.txt/);
  });

  it.skipIf(process.platform === "win32")("环境文件里没有 WINEPREFIX：报错说哪个文件、怎么指；有就用它", () => {
    const envSh = join(dir, "env.sh");
    writeFileSync(envSh, "export WINEARCH=win64\n");
    expect(() => innoLicenseDefault(undefined, envSh, BASE)).toThrow(
      `不知道 Inno 的 license.txt 在哪：环境文件 ${envSh} 里没有设 WINEPREFIX。用 --wineprefix <目录>（或 OPENDOTS_WINEPREFIX）指出装了 Inno 7 的 wine 前缀，或者用 --inno-license <文件>`,
    );
    writeFileSync(envSh, "export WINEPREFIX=/tc/wine\n");
    expect(innoLicenseDefault(undefined, envSh, BASE)).toBe("/tc/wine/drive_c/Inno7/license.txt");
  });
});

describe("innoSetupPlan", () => {
  it("Windows 上不要环境文件，直接跑本机的 ISCC；别处要环境文件；给了 --inno-license 就用它", () => {
    expect(innoSetupPlan({ platform: "win32", toolchainEnv: null, winePrefix: undefined, innoLicense: "C:\\Inno\\license.txt", baseEnv: BASE })).toEqual({
      envSh: null,
      license: "C:\\Inno\\license.txt",
    });
    expect(() => innoSetupPlan({ platform: "win32", toolchainEnv: null, winePrefix: undefined, innoLicense: undefined, baseEnv: BASE })).toThrow(/^要 Inno 的 license\.txt/);
    expect(() => innoSetupPlan({ platform: "linux", toolchainEnv: null, winePrefix: "/w", innoLicense: "/l.txt", baseEnv: BASE })).toThrow(
      /^在 wine 里跑 ISCC 出安装程序要 mono、wine 的环境文件/,
    );
  });

  it.skipIf(process.platform === "win32")("Linux 计划从 bash 环境文件读取 wine 前缀，也允许显式覆盖", () => {
    const envSh = join(dir, "env.sh");
    writeFileSync(envSh, "export WINEPREFIX=/tc/wine\n");
    expect(innoSetupPlan({ platform: "linux", toolchainEnv: envSh, winePrefix: undefined, innoLicense: undefined, baseEnv: BASE })).toEqual({
      envSh,
      license: join("/tc/wine", "drive_c", "Inno7", "license.txt"),
    });
    expect(innoSetupPlan({ platform: "linux", toolchainEnv: envSh, winePrefix: "/w", innoLicense: undefined, baseEnv: BASE }).license).toBe(join("/w", "drive_c", "Inno7", "license.txt"));
  });
});

describe("build.ts 在 Linux 上出 Windows 包", () => {
  // 早停在 main() 里 parseArgs 之后、"1 检查"（git status）之前。PATH 里放假的 git、pnpm：被起了就留下记号
  it.skipIf(process.platform === "win32")("没给环境文件（去掉 OPENDOTS_TOOLCHAIN_ENV）：一开始就停，退出码 2，不跑 git、pnpm", () => {
    const bin = join(dir, "bin");
    const mark = join(dir, "ran");
    mkdirSync(bin);
    for (const name of ["git", "pnpm"]) {
      const p = join(bin, name);
      writeFileSync(p, `#!/bin/sh\necho ${name} >> '${mark}'\nexit 1\n`);
      chmodSync(p, 0o755);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter) };
    delete env.OPENDOTS_TOOLCHAIN_ENV;
    const r = spawnSync(process.execPath, [join(REPO, "scripts", "package", "build.ts"), "--target", "win-x64"], { cwd: REPO, env, encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(2);
    expect(r.stderr.trim()).toBe(
      "在 Linux 上出 Windows 包（--target win-x64）要 mono、wine 的环境文件：用 --toolchain-env <文件> 或环境变量 OPENDOTS_TOOLCHAIN_ENV 指定，没有默认位置。" +
        "照 scripts/package/windows/toolchain-env.example.sh 写一份（要装什么见 scripts/package/windows/README.md）",
    );
    expect(r.stdout).not.toContain("== 1 检查");
    expect(existsSync(mark)).toBe(false);
  });
});
