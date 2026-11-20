// SPDX-License-Identifier: GPL-3.0-or-later
// 给 build-windows.ps1 用：把要编的 C# 源码准备到一个目录（和 build.ts 用 mcs 编的是同一份，lib/csharp.ts 的 prepareCsharp）。
//
//   node scripts/package/emit-csharp.ts <输出目录> [--tray-dir <目录>]
//
// 写出 odjob.cs（S/process/odjob-source.ts 的 ODJOB_SOURCE 原样）、托盘的 AssemblyInfo.g.cs（版本号来自 S/version.ts），
// 再写一个 tray-sources.txt：托盘要编的 .cs 的绝对路径，一行一个（没有托盘源码时是空文件）。提醒打到 stderr。
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { ODJOB_SOURCE } from "../../packages/server/src/process/odjob-source.ts";
import { VERSION } from "../../packages/server/src/version.ts";
import { prepareCsharp } from "./lib/csharp.ts";

const REPO = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const args = process.argv.slice(2);
const out = args[0];
const ti = args.indexOf("--tray-dir");
const trayDir = ti >= 0 && args[ti + 1] !== undefined ? resolve(args[ti + 1] as string) : join(REPO, "native", "windows", "tray");
if (out === undefined || out.startsWith("--")) {
  console.error("用法：node scripts/package/emit-csharp.ts <输出目录> [--tray-dir <目录>]");
  process.exitCode = 2;
} else {
  const outDir = resolve(out);
  mkdirSync(outDir, { recursive: true });
  const commit = execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim();
  const prep = prepareCsharp({ outDir, trayDir, odjobSource: ODJOB_SOURCE, version: VERSION, commit });
  writeFileSync(join(outDir, "tray-sources.txt"), prep.traySources.map((s) => `${s}\n`).join(""), "utf8");
  for (const w of prep.warnings) console.error(w);
  console.log(`odjob.cs、tray-sources.txt（托盘 ${prep.traySources.length} 个文件）写在 ${outDir}`);
}
