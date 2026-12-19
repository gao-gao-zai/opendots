// SPDX-License-Identifier: GPL-3.0-or-later
// Windows C# 小程序（m6-spec 3.2 第 5 步、3.3；m6-checks F6）。
//   - odjob.exe：本文件用 mono 的 mcs 编，-target:exe（控制台子系统 3）。源码是 S/process/odjob-source.ts 的 ODJOB_SOURCE
//     原样写成文件，和服务在 Windows 上现编的是同一份（3.1）。
//       - -sdk:4.8：mcs 默认对照的是 mono 自己的 4.5 程序集，比 .NET Framework 4.8 多出一些接口（比如 Process.StandardInputEncoding），
//         编得过，到 Windows 上一跑到就 MissingMethodException。-sdk:4.8 对照 /usr/lib/mono/4.8-api 的参考程序集，编不过就早发现。
//       - -langversion:5：Windows 自带的 csc（build-windows.ps1 的退路）只支持 C# 5，源码按 C# 5 写（3.2 第 5 步）。
//   - od-sandbox.exe：内置 Agent 沙箱启动器，和开发版共用 ODSANDBOX_SOURCE；控制台程序，需引用 System.Web.Extensions。
//   - OpenDots.exe（托盘）：不在这里拼源文件和参数，直接调 D 块的 native/windows/tray/build.sh（buildTrayWithScript）：
//     它自己生成 BuildInfo.cs（程序集特性、版本号），用 tools/ResGen.cs 写出图标、版本信息、清单的 .res 再 -win32res 嵌进去，
//     编完查 PE 子系统和引用表。build.ts 拿回 OpenDots.exe、OpenDots.ico，自己再查一遍 PE 头和引用表（两道都留着）。
//     Windows 上的退路 build-windows.ps1 照 build.sh 的三步用 csc 编；它要的 BuildInfo.cs 由 trayBuildInfoCs 按 build.sh 的
//     模板生成（emit-csharp.ts 写出来），单测 tray-build.test.ts 拿 build.sh 的原文对照。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInToolchain, type RunResult } from "./exec.ts";
import { parseMonodisAssemblyRefs, type AssemblyRef } from "./pe.ts";

export interface McsOptions {
  out: string;
  sources: readonly string[];
  target: "exe" | "winexe";
  refs?: readonly string[];
}

/** mcs 的参数。 */
export function mcsArgs(o: McsOptions): string[] {
  return ["-sdk:4.8", "-langversion:5", `-target:${o.target}`, "-optimize+", "-warnaserror-", `-out:${o.out}`, ...(o.refs ?? []).map((r) => `-r:${r}`), ...o.sources];
}

export async function compileCs(envSh: string, o: McsOptions): Promise<string> {
  const r = await runInToolchain(envSh, "mcs", mcsArgs(o));
  return (r.stdout + r.stderr).trim();
}

/** monodis --assemblyref 列出引用表。 */
export async function assemblyRefs(envSh: string, exe: string): Promise<AssemblyRef[]> {
  const r = await runInToolchain(envSh, "monodis", ["--assemblyref", exe]);
  return parseMonodisAssemblyRefs(r.stdout);
}

/** 把 ODJOB_SOURCE 原样写成 <outDir>/odjob.cs，返回路径。build.ts（mcs）和 emit-csharp.ts（给 build-windows.ps1）共用。 */
export function writeOdjobSource(outDir: string, odjobSource: string): string {
  const p = join(outDir, "odjob.cs");
  writeFileSync(p, odjobSource, "utf8");
  return p;
}

/** 内置 Agent 沙箱启动器，两条构建路径都写入同一份 C# 源码。 */
export function writeWindowsSandboxSource(outDir: string, source: string): string {
  const p = join(outDir, "od-sandbox.cs");
  writeFileSync(p, source, "utf8");
  return p;
}

/** 托盘的 commit 写法：和 build.sh 的默认值一样取前 12 位（git rev-parse --short=12）。 */
export function trayCommit(commit: string): string {
  return commit.slice(0, 12);
}

/** build.sh 对版本号、commit 的格式要求（照抄它的正则；不合格时它以退出码 1 结束）。 */
export const TRAY_VERSION_RE = /^[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.+-]+)?$/;
export const TRAY_COMMIT_RE = /^[0-9A-Za-z._-]{1,64}$/;

/**
 * 4 段的数字版本（AssemblyVersion 只认数字），照 build.sh：去掉第一个 - 或 + 起的后缀，点不够 3 个就补 ".0"。
 * "0.1.0" → "0.1.0.0"，"1.2.3-beta.1" → "1.2.3.0"，"1" → "1.0.0.0"。
 */
export function trayNumericVersion(version: string): string {
  let n = version.replace(/[-+].*$/, "");
  while ((n.match(/\./g) ?? []).length < 3) n = `${n}.0`;
  return n;
}

/**
 * 托盘的 BuildInfo.cs，和 native/windows/tray/build.sh 里 `cat >"$OBJ/BuildInfo.cs" <<EOF` 生成的逐字节一样
 * （单测从 build.sh 读出模板对照）。build-windows.ps1 的退路用它（经 emit-csharp.ts）。
 */
export function trayBuildInfoCs(version: string, commit: string): string {
  if (!TRAY_VERSION_RE.test(version)) throw new Error(`版本号不对：${version}`);
  if (!TRAY_COMMIT_RE.test(commit)) throw new Error(`commit 不对：${commit}`);
  const numver = trayNumericVersion(version);
  return [
    "// 由 native/windows/tray/build.sh 生成，不要手改。",
    "using System.Reflection;",
    "using System.Runtime.Versioning;",
    `[assembly: AssemblyTitle("OpenDots")]`,
    `[assembly: AssemblyDescription("OpenDots 的托盘和启动器")]`,
    `[assembly: AssemblyCompany("OpenDots")]`,
    `[assembly: AssemblyProduct("OpenDots")]`,
    `[assembly: AssemblyCopyright("Copyright (C) 2026 gao-gao-zai (GPL-3.0-or-later)")]`,
    `[assembly: AssemblyVersion("${numver}")]`,
    `[assembly: AssemblyFileVersion("${numver}")]`,
    `[assembly: AssemblyInformationalVersion("${version}+${commit}")]`,
    `[assembly: TargetFramework(".NETFramework,Version=v4.8", FrameworkDisplayName = ".NET Framework 4.8")]`,
    "static class BuildInfo {",
    `  public const string Version = "${version}";`,
    `  public const string Commit = "${commit}";`,
    "}",
    "",
  ].join("\n");
}

export interface TrayBuild {
  exe: string;
  ico: string;
  /** build.sh 的全部输出（stdout 加 stderr）。 */
  output: string;
}

/**
 * 在 Linux 上编托盘：bash <trayDir>/build.sh --out <outDir> --version <版本> --commit <commit>（经工具链环境，mono 要它）。
 * 失败时抛错，错误里带 build.sh 的输出末尾（mcs 的报错在 stdout，build.sh 自己的报错在 stderr，两边都带）。
 */
export async function buildTrayWithScript(o: { envSh: string; trayDir: string; outDir: string; version: string; commit: string }): Promise<TrayBuild> {
  const script = join(o.trayDir, "build.sh");
  const r = await runInToolchain(o.envSh, "bash", [script, "--out", o.outDir, "--version", o.version, "--commit", o.commit], { allowFail: true });
  const output = combinedOutput(r);
  if (r.code !== 0 || r.signal !== null) {
    throw new Error(`编托盘失败（${script} 退出码 ${r.code ?? r.signal}）：\n${tailLines(output, 40)}`);
  }
  return { exe: join(o.outDir, "OpenDots.exe"), ico: join(o.outDir, "OpenDots.ico"), output };
}

function combinedOutput(r: RunResult): string {
  return [r.stdout.trim(), r.stderr.trim()].filter((s) => s !== "").join("\n");
}

function tailLines(s: string, n: number): string {
  return s
    .split("\n")
    .slice(-n)
    .map((l) => `    ${l}`)
    .join("\n");
}
