// SPDX-License-Identifier: GPL-3.0-or-later
// 给 build-windows.ps1 用：把 Windows 上要编的 C# 源码里由构建生成的那部分写到一个目录。
//
//   node scripts/package/emit-csharp.ts <输出目录>
//
// 写出：
//   odjob.cs        S/process/odjob-source.ts 的 ODJOB_SOURCE 原样（和 build.ts 用 mcs 编的、服务现编的是同一份）
//   od-sandbox.cs   内置 Agent Windows 沙箱的 ODSANDBOX_SOURCE 原样
//   BuildInfo.cs    托盘的程序集特性和版本号，和 native/windows/tray/build.sh 生成的逐字节一样（lib/csharp.ts 的 trayBuildInfoCs，
//                   单测拿 build.sh 的原文对照）；版本号来自 S/version.ts，commit 取 HEAD 的前 12 位（build.sh 的默认值）
//   buildinfo.json  {version, commit}：ps1 给 ResGen.exe 传 --version、--commit 用
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { ODJOB_SOURCE } from "../../packages/server/src/process/odjob-source.ts";
import { ODSANDBOX_SOURCE } from "../../packages/server/src/builtin/windows-native-source.ts";
import { VERSION } from "../../packages/server/src/version.ts";
import { trayBuildInfoCs, trayCommit, writeOdjobSource, writeWindowsSandboxSource } from "./lib/csharp.ts";

const REPO = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const out = process.argv[2];
if (out === undefined || out.startsWith("--") || process.argv.length > 3) {
  console.error("用法：node scripts/package/emit-csharp.ts <输出目录>");
  process.exitCode = 2;
} else {
  const outDir = resolve(out);
  mkdirSync(outDir, { recursive: true });
  const commit = trayCommit(execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim());
  writeOdjobSource(outDir, ODJOB_SOURCE);
  writeWindowsSandboxSource(outDir, ODSANDBOX_SOURCE);
  writeFileSync(join(outDir, "BuildInfo.cs"), trayBuildInfoCs(VERSION, commit), "utf8");
  writeFileSync(join(outDir, "buildinfo.json"), `${JSON.stringify({ version: VERSION, commit })}\n`, "utf8");
  console.log(`odjob.cs、od-sandbox.cs、BuildInfo.cs、buildinfo.json 写在 ${outDir}（版本 ${VERSION}，commit ${commit}）`);
}
