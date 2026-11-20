// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘的两条构建路径对得上（m6-spec 3.3）：Linux 上 build.ts 直接调 D 块的 native/windows/tray/build.sh；Windows 上的退路
// scripts/package/build-windows.ps1 用 csc 照 build.sh 的三步编。ps1 在 Linux 上跑不了，这里从两个文件的原文里读出列表和参数比对：
// D 块改了 build.sh（ResGen 的源文件、SRC、引用、PeCheck 的参数、BuildInfo.cs 的模板、补 4 段版本号的规则），这里就失败，
// 照着改 build-windows.ps1 和 lib/csharp.ts 的 trayBuildInfoCs。
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildTrayWithScript, TRAY_COMMIT_RE, TRAY_VERSION_RE, trayBuildInfoCs, trayCommit, trayNumericVersion } from "./csharp.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const TRAY = join(REPO, "native", "windows", "tray");
const buildShRaw = readFileSync(join(TRAY, "build.sh"), "utf8");
/** 续行（行末的 \）接起来，一条命令一行。 */
const buildSh = buildShRaw.replaceAll("\\\n", " ");
const ps1Raw = readFileSync(join(REPO, "scripts", "package", "build-windows.ps1"), "utf8");
const ps1 = ps1Raw.replace(/^\uFEFF/, "");

function lineWith(text: string, needle: string, what: string): string {
  const hits = text.split("\n").filter((l) => l.includes(needle));
  if (hits.length !== 1) throw new Error(`${what}：含 ${needle} 的行应该正好一行，实际 ${hits.length} 行`);
  return hits[0] as string;
}

/** build.sh 里 "$HERE/<相对路径>" 形式的文件。 */
function hereFiles(line: string): string[] {
  return [...line.matchAll(/"\$HERE\/([^"]+)"/g)].map((m) => m[1] as string);
}

function mcsRefs(line: string): string[] {
  return [...line.matchAll(/-r:([\w.]+\.dll)/g)].map((m) => m[1] as string);
}

function flags(line: string): string[] {
  return [...line.matchAll(/(?<![\w-])--[a-z]+/g)].map((m) => m[0]).sort();
}

/** ps1 里 `$name = @(...)` 的字符串元素（单行或多行都行）。 */
function ps1Array(name: string): string[] {
  const m = new RegExp(`\\$${name} = @\\(([^)]*)\\)`).exec(ps1);
  if (m === null) throw new Error(`build-windows.ps1 里没有 $${name} = @(...)`);
  return [...(m[1] as string).matchAll(/'([^']*)'/g)].map((x) => x[1] as string);
}

const sorted = (a: readonly string[]): string[] => [...a].sort();
const slash = (p: string): string => p.replaceAll("\\", "/");

describe("build-windows.ps1 和 native/windows/tray/build.sh 对得上", () => {
  it("第 1 步 ResGen 的源文件一样", () => {
    const sh = hereFiles(lineWith(buildSh, '-out:"$OBJ/ResGen.exe"', "build.sh 第 1 步"));
    expect(sh.length).toBeGreaterThan(0);
    expect(sorted(ps1Array("resGenSources").map(slash))).toEqual(sorted(sh));
  });

  it("第 1 步跑 ResGen 的参数一样", () => {
    const sh = flags(lineWith(buildSh, 'mono "$OBJ/ResGen.exe"', "build.sh 跑 ResGen"));
    expect(sh).toEqual(["--commit", "--ico", "--manifest", "--out", "--version"]);
    expect(flags(lineWith(ps1, "& $resGenExe --version", "ps1 跑 ResGen"))).toEqual(sh);
  });

  it("第 2 步托盘的源文件：build.sh 的 SRC 正好是 src/*.cs 的全部（ps1 取 src\\*.cs）", () => {
    const m = /^SRC=\(\n([\s\S]*?)\n\)$/m.exec(buildShRaw);
    expect(m).not.toBeNull();
    const src = hereFiles((m as RegExpExecArray)[1] as string);
    const onDisk = readdirSync(join(TRAY, "src"))
      .filter((f) => f.endsWith(".cs"))
      .map((f) => `src/${f}`);
    expect(sorted(src)).toEqual(sorted(onDisk));
    // 编托盘那条命令用的就是 SRC，另加生成的 BuildInfo.cs
    const trayLine = lineWith(buildSh, '-out:"$OUT/OpenDots.exe"', "build.sh 第 2 步");
    expect(trayLine).toContain('"${SRC[@]}" "$OBJ/BuildInfo.cs"');
    expect(ps1).toMatch(/Get-ChildItem -LiteralPath \$traySrcDir -File \| Where-Object \{ \$_\.Extension -eq '\.cs' \}/);
  });

  it("引用：ps1 的等于 build.sh 的 -r: 加 System.Core（mcs 默认就引用它，csc 带 /noconfig 要明写）", () => {
    const withCore = (refs: string[]): string[] => sorted([...new Set([...refs, "System.Core.dll"])]);
    expect(sorted(ps1Array("resGenRefs"))).toEqual(withCore(mcsRefs(lineWith(buildSh, '-out:"$OBJ/ResGen.exe"', "build.sh 第 1 步"))));
    expect(sorted(ps1Array("trayRefs"))).toEqual(withCore(mcsRefs(lineWith(buildSh, '-out:"$OUT/OpenDots.exe"', "build.sh 第 2 步"))));
  });

  it("第 3 步：PeCheck 的参数、允许的引用一样", () => {
    const pe = lineWith(buildSh, 'mono "$OBJ/PeCheck.exe"', "build.sh 跑 PeCheck");
    const shArgs = (pe.split('"$OUT/OpenDots.exe"')[1] as string).trim().split(/\s+/);
    expect(shArgs).toEqual(["--subsystem", "2", "--resources", "3,14,16,24"]);
    expect(ps1Array("peCheckArgs")).toEqual(shArgs);
    const allowed = /^\s*(mscorlib\|[^)]*)\)\s*;;/m.exec(buildShRaw);
    expect(allowed).not.toBeNull();
    expect(sorted(ps1Array("allowedRefs"))).toEqual(sorted(((allowed as RegExpExecArray)[1] as string).split("|")));
    // 版本：build.sh 认 4.0.0.0 和 2.0.0.0
    expect(buildShRaw).toContain('*"Version=4.0.0.0"*|*"Version=2.0.0.0"*');
    expect(ps1).toContain("$v -ne '4.0.0.0' -and $v -ne '2.0.0.0'");
  });

  it("编译参数对上 build.sh 的 MCS（C# 5、警告当错误、UTF-8 源码），托盘是 winexe 带 -win32res", () => {
    const mcs = lineWith(buildSh, "MCS=(mcs", "build.sh 的 MCS");
    for (const f of ["-sdk:4.8", "-langversion:5", "-optimize+", "-warn:4", "-warnaserror+", "-nowarn:1591", "-codepage:utf8"]) expect(mcs).toContain(f);
    const common = ps1Array("cscCommon");
    for (const f of ["/noconfig", "/langversion:5", "/optimize+", "/warn:4", "/warnaserror+", "/nowarn:1591", "/codepage:65001"]) expect(common).toContain(f);
    expect(lineWith(buildSh, '-out:"$OUT/OpenDots.exe"', "build.sh 第 2 步")).toMatch(/-target:winexe -platform:anycpu .*-win32res:"\$OBJ\/OpenDots\.res"/);
    expect(ps1).toContain("@('/target:winexe', '/platform:anycpu', \"/out:$trayExe\", \"/win32res:$res\")");
  });

  it("ps1 带 UTF-8 BOM（Windows PowerShell 5.1 按它认 UTF-8）", () => {
    expect(ps1Raw.startsWith("\uFEFF")).toBe(true);
  });
});

describe("BuildInfo.cs 和 build.sh 生成的一样（build-windows.ps1 经 emit-csharp.ts 用）", () => {
  const m = /cat >"\$OBJ\/BuildInfo\.cs" <<EOF\n([\s\S]*?\n)EOF\n/.exec(buildShRaw);

  it("照 build.sh 的模板代进版本号、4 段版本、commit，逐字节一样", () => {
    expect(m).not.toBeNull();
    const template = (m as RegExpExecArray)[1] as string;
    for (const [version, commit] of [
      ["0.1.0", "6915c6a0b1c2"],
      ["1.2.3-beta.1", "abcdef012345"],
      ["2.0", "x"],
    ] as const) {
      const expected = template.replaceAll("$NUMVER", trayNumericVersion(version)).replaceAll("$VERSION", version).replaceAll("$COMMIT", commit);
      expect(expected).not.toContain("$");
      expect(trayBuildInfoCs(version, commit)).toBe(expected);
    }
  });

  it.skipIf(process.platform === "win32")("补 4 段数字版本的规则：拿 build.sh 里那两行原样跑，和 trayNumericVersion 一样", () => {
    const lines = buildShRaw.split("\n");
    const at = lines.findIndex((l) => l.startsWith("NUMVER="));
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toMatch(/^while .*NUMVER.*done$/);
    const snippet = ['VERSION="$1"', lines[at], lines[at + 1], 'printf "%s" "$NUMVER"'].join("\n");
    for (const v of ["0.1.0", "1.2.3-beta.1", "1.2.3+build.5", "1", "1.2", "1.2.3.4", "10.20.30-rc"]) {
      expect(execFileSync("bash", ["-c", snippet, "bash", v], { encoding: "utf8" })).toBe(trayNumericVersion(v));
    }
  });

  it("版本号、commit 的格式要求和 build.sh 一样；commit 取前 12 位（build.sh 的默认值）", () => {
    expect(buildShRaw).toContain(`grep -Eq '${TRAY_VERSION_RE.source}'`);
    expect(buildShRaw).toContain(`grep -Eq '${TRAY_COMMIT_RE.source}'`);
    expect(buildShRaw).toContain("rev-parse --short=12 HEAD");
    expect(trayCommit("6915c6a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6")).toBe("6915c6a0b1c2");
    expect(() => trayBuildInfoCs("v0.1", "abc")).toThrow(/版本号不对/);
    expect(() => trayBuildInfoCs("0.1.0", "a b")).toThrow(/commit 不对/);
  });
});

describe.skipIf(process.platform === "win32")("buildTrayWithScript（假的 build.sh 和空的 env.sh，不碰工具目录）", () => {
  function fakeTray(script: string): { dir: string; envSh: string } {
    const dir = mkdtempSync(join(tmpdir(), "od-tray-build-"));
    writeFileSync(join(dir, "env.sh"), "true\n");
    writeFileSync(join(dir, "build.sh"), script);
    return { dir, envSh: join(dir, "env.sh") };
  }

  it("参数照传，成功时给出 OpenDots.exe、OpenDots.ico 的位置和全部输出", async () => {
    const t = fakeTray('echo "args: $*"\necho "警告" >&2\n');
    try {
      const r = await buildTrayWithScript({ envSh: t.envSh, trayDir: t.dir, outDir: join(t.dir, "out"), version: "0.1.0", commit: "abc123" });
      expect(r.exe).toBe(join(t.dir, "out", "OpenDots.exe"));
      expect(r.ico).toBe(join(t.dir, "out", "OpenDots.ico"));
      expect(r.output).toBe(`args: --out ${join(t.dir, "out")} --version 0.1.0 --commit abc123\n警告`);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("build.sh 失败：抛错，带退出码和 stdout（mcs 的报错）、stderr（build.sh 自己的）的末尾", async () => {
    const t = fakeTray('echo "TrayCore.cs(10,5): error CS1525: Unexpected symbol"\necho "build.sh：引用了不该引用的程序集 X" >&2\nexit 3\n');
    try {
      const p = buildTrayWithScript({ envSh: t.envSh, trayDir: t.dir, outDir: join(t.dir, "out"), version: "0.1.0", commit: "abc" });
      await expect(p).rejects.toThrow(/编托盘失败（.*build\.sh 退出码 3）[\s\S]*error CS1525[\s\S]*引用了不该引用的程序集 X/);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});
