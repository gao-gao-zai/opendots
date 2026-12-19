// SPDX-License-Identifier: GPL-3.0-or-later
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ODSANDBOX_CSC_FLAGS } from "../../../packages/server/src/builtin/windows-native.ts";
import { ODSANDBOX_SOURCE, ODSANDBOX_VERSION } from "../../../packages/server/src/builtin/windows-native-source.ts";
import { writeWindowsSandboxSource } from "./csharp.ts";
import { checkAssemblyRefs, checkPe, readPeInfo, SUBSYSTEM_CONSOLE, type AssemblyRef } from "./pe.ts";
import { checkWindowsSandboxVersion } from "./self-check.ts";

const ps1 = readFileSync(fileURLToPath(new URL("../build-windows.ps1", import.meta.url)), "utf8");
const compilerFlags = /\$sandboxCscFlags = @\(([^)]*)\)/.exec(ps1)?.[1];
if (compilerFlags === undefined) throw new Error("build-windows.ps1 缺 sandboxCscFlags");
const flags = [...compilerFlags.matchAll(/'([^']*)'/g)].map(m => m[1]!);
const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
const csc = ["Framework64", "Framework"].map(dir => join(systemRoot, "Microsoft.NET", dir, "v4.0.30319", "csc.exe")).find(existsSync);

describe("内置 Windows 沙箱的打包编译", () => {
  it("发行版和开发版使用相同 csc 参数，源文件按原始 UTF-8 写入", () => {
    expect(flags).toEqual(ODSANDBOX_CSC_FLAGS);
    const dir = mkdtempSync(join(tmpdir(), "od-package-sandbox-[test]-"));
    try {
      const source = writeWindowsSandboxSource(dir, ODSANDBOX_SOURCE);
      expect(source).toBe(join(dir, "od-sandbox.cs"));
      expect(readFileSync(source, "utf8")).toBe(ODSANDBOX_SOURCE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("用打包参数编译 helper，核对 PE、Framework 引用和协议版本", async () => {
    expect(csc, "Windows 缺少 .NET Framework csc").toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "od-package-sandbox-[test]-"));
    try {
      const source = writeWindowsSandboxSource(dir, ODSANDBOX_SOURCE);
      const executable = join(dir, "od-sandbox.exe");
      execFileSync(csc!, [...flags, `/out:${executable}`, source], { windowsHide: true, encoding: "utf8", timeout: 30_000 });
      expect(checkPe(readPeInfo(readFileSync(executable)), SUBSYSTEM_CONSOLE)).toEqual([]);
      // ReflectionOnlyLoad 只读程序集元数据，不执行入口；Windows PowerShell 5.1 与正式打包脚本一致。
      const refScript = [
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        `$asm = [System.Reflection.Assembly]::ReflectionOnlyLoad([System.IO.File]::ReadAllBytes('${executable.replaceAll("'", "''")}'))`,
        "$refs = @($asm.GetReferencedAssemblies() | ForEach-Object { [pscustomobject]@{ name = $_.Name; version = $_.Version.ToString(); publicKey = ([BitConverter]::ToString($_.GetPublicKeyToken())).Replace('-', '').ToLowerInvariant() } })",
        "ConvertTo-Json -InputObject $refs -Compress",
      ].join("\n");
      const output = execFileSync(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(refScript, "utf16le").toString("base64")], { windowsHide: true, encoding: "utf8", timeout: 30_000 });
      expect(checkAssemblyRefs(JSON.parse(output.trim()) as AssemblyRef[])).toEqual([]);
      await expect(checkWindowsSandboxVersion({ executable, expected: ODSANDBOX_VERSION })).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 70_000);
});
