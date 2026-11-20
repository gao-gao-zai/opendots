// SPDX-License-Identifier: GPL-3.0-or-later
// 编两个 C# 小程序（m6-spec 3.2 第 5 步、3.3；m6-checks F6）：mono 的 mcs，一律 -sdk:4.8。
//   - mcs 默认对照的是 mono 自己的 4.5 程序集，比 .NET Framework 4.8 多出一些接口（比如 Process.StandardInputEncoding），
//     编得过，到 Windows 上一跑到就 MissingMethodException。-sdk:4.8 对照 /usr/lib/mono/4.8-api 的参考程序集，编不过就早发现。
//   - -langversion:5：Windows 自带的 csc（build-windows.ps1 的退路，Add-Type）只支持 C# 5，源码按 C# 5 写（3.2 第 5 步）。
//   - odjob.exe：-target:exe（控制台子系统 3），源码是 S/process/odjob-source.ts 的 ODJOB_SOURCE 原样写成文件，
//     和服务在 Windows 上现编的是同一份（3.1）。
//   - OpenDots.exe：-target:winexe（GUI 子系统 2），引用 System.Windows.Forms、System.Drawing，源码是 native/windows/tray/ 下的
//     .cs（不含测试），另加构建时生成的 AssemblyInfo（版本号来自 S/version.ts）。
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { runInToolchain } from "./exec.ts";
import { parseMonodisAssemblyRefs, type AssemblyRef } from "./pe.ts";

export interface McsOptions {
  out: string;
  sources: readonly string[];
  target: "exe" | "winexe";
  refs?: readonly string[];
  /** 其他参数（-win32icon:、-win32manifest:、@响应文件）。 */
  extra?: readonly string[];
}

/** mcs 的参数。 */
export function mcsArgs(o: McsOptions): string[] {
  return [
    "-sdk:4.8",
    "-langversion:5",
    `-target:${o.target}`,
    "-optimize+",
    "-warnaserror-",
    `-out:${o.out}`,
    ...(o.refs ?? []).map((r) => `-r:${r}`),
    ...(o.extra ?? []),
    ...o.sources,
  ];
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

/** 托盘的源码文件：tray 目录下所有 .cs，跳过 test/、tests/、bin/、obj/ 目录和 *Test.cs、*Tests.cs。按路径排序。 */
export function traySources(trayDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (!/^(test|tests|bin|obj)$/i.test(name)) walk(p);
      } else if (name.endsWith(".cs") && !/Tests?\.cs$/.test(name)) {
        out.push(p);
      }
    }
  };
  walk(trayDir);
  return out.sort((a, b) => relative(trayDir, a).localeCompare(relative(trayDir, b)));
}

/**
 * 托盘的程序集信息（mcs 按它生成 Win32 版本资源）。版本 x.y.z 补成 x.y.z.0；InformationalVersion 带 commit。
 * skip 里的属性（源码自己写了的，比如 "AssemblyTitle"）不生成，免得重复（CS0579）。
 */
export function trayAssemblyInfo(version: string, commit: string, skip: ReadonlySet<string> = new Set()): string {
  const numeric = /^\d+\.\d+\.\d+$/.test(version) ? `${version}.0` : "0.0.0.0";
  const esc = (s: string): string => s.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const attrs: [string, string][] = [
    ["AssemblyTitle", "OpenDots"],
    ["AssemblyProduct", "OpenDots"],
    ["AssemblyDescription", "OpenDots 托盘和启动器"],
    ["AssemblyCopyright", "OpenDots，GPL-3.0-or-later"],
    ["AssemblyVersion", numeric],
    ["AssemblyFileVersion", numeric],
    ["AssemblyInformationalVersion", `${version}+${commit.slice(0, 12)}`],
  ];
  return [
    "// SPDX-License-Identifier: GPL-3.0-or-later",
    "// 构建脚本生成（scripts/package/lib/csharp.ts），不要手改：版本号来自 packages/server/src/version.ts。",
    "using System.Reflection;",
    ...attrs.filter(([name]) => !skip.has(name)).map(([name, value]) => `[assembly: ${name}("${esc(value)}")]`),
    "",
  ].join("\n");
}

/** 源码里已经写了的程序集属性名（[assembly: AssemblyTitle(…)] → "AssemblyTitle"）。参数是源码的内容。 */
export function declaredAssemblyAttributes(texts: readonly string[]): Set<string> {
  return new Set(texts.flatMap((s) => [...s.matchAll(/\[assembly:\s*(?:System\.Reflection\.)?(Assembly\w+?)(?:Attribute)?\s*\(/g)].map((m) => m[1] as string)));
}

export interface PreparedCsharp {
  /** odjob.cs：ODJOB_SOURCE 原样写出来的。 */
  odjobCs: string;
  /** 托盘的源码（含生成的 AssemblyInfo.g.cs）；没有托盘源码时为空。 */
  traySources: string[];
  /** 提醒（托盘源码自己写了版本号这类）。 */
  warnings: string[];
}

/**
 * 把要编的 C# 源码准备到 outDir：odjob.cs（ODJOB_SOURCE 原样）、托盘的 AssemblyInfo.g.cs（源码写过的属性不生成）。
 * build.ts（mcs）和 build-windows.ps1（Add-Type，经 emit-csharp.ts）用同一份，两条路编的是一样的源码。
 */
export function prepareCsharp(o: { outDir: string; trayDir: string; odjobSource: string; version: string; commit: string }): PreparedCsharp {
  const odjobCs = join(o.outDir, "odjob.cs");
  writeFileSync(odjobCs, o.odjobSource, "utf8");
  const sources = existsSync(o.trayDir) ? traySources(o.trayDir) : [];
  if (sources.length === 0) return { odjobCs, traySources: [], warnings: [] };
  const declared = declaredAssemblyAttributes(sources.map((s) => readFileSync(s, "utf8")));
  const info = join(o.outDir, "AssemblyInfo.g.cs");
  writeFileSync(info, trayAssemblyInfo(o.version, o.commit, declared), "utf8");
  const selfVersioned = ["AssemblyVersion", "AssemblyFileVersion", "AssemblyInformationalVersion"].filter((a) => declared.has(a));
  const warnings = selfVersioned.length > 0 ? [`托盘源码里自己写了 ${selfVersioned.join("、")}，没有生成：版本号要和 S/version.ts 的 VERSION（${o.version}）一致`] : [];
  return { odjobCs, traySources: [...sources, info], warnings };
}
