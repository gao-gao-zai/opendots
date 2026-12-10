// SPDX-License-Identifier: GPL-3.0-or-later
// 命令编排测试专用：只执行 -C/-- 指定的命令，不提供任何隔离，也不加载模型。
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenDotsOptions } from "@opendots/server";
import { mockWindowsSandboxRuntime } from "./mock-windows-sandbox.ts";

export function mockSandboxBinary(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, process.platform === "win32" ? "mock-sandbox.exe" : "mock-sandbox");
  if (process.platform !== "win32") {
    writeFileSync(bin, '#!/bin/sh\ncwd=.\nwhile [ $# -gt 0 ]; do\n  case "$1" in\n    -C) cwd=$2; shift 2 ;;\n    --) shift; break ;;\n    *) shift ;;\n  esac\ndone\ncd "$cwd" && exec "$@"\n');
    chmodSync(bin, 0o755);
    return bin;
  }
  const compiler = ["Framework64", "Framework"].map((d) => join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", d, "v4.0.30319", "csc.exe")).find(existsSync);
  if (!compiler) throw new Error("Windows command fixture requires the .NET Framework compiler");
  const source = `${bin}.cs`;
  writeFileSync(source, String.raw`using System; using System.Diagnostics; using System.Text;
class MockSandbox {
  static string Quote(string s) {
    var b = new StringBuilder("\""); int slashes = 0;
    foreach (char c in s) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') b.Append('\\', slashes * 2 + 1);
      else b.Append('\\', slashes);
      b.Append(c); slashes = 0;
    }
    b.Append('\\', slashes * 2); return b.Append('"').ToString();
  }
  static int Main(string[] args) {
    string cwd = "."; int i = 0;
    for (; i < args.Length; i++) {
      if (args[i] == "-C" && i + 1 < args.Length) cwd = args[++i];
      else if (args[i] == "--") { i++; break; }
    }
    if (i >= args.Length) return 2;
    var start = new ProcessStartInfo(args[i++]); start.UseShellExecute = false; start.WorkingDirectory = cwd;
    var command = new StringBuilder();
    for (; i < args.Length; i++) { if (command.Length > 0) command.Append(' '); command.Append(Quote(args[i])); }
    start.Arguments = command.ToString();
    using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
  }
}`);
  try { execFileSync(compiler, ["/nologo", "/target:exe", `/out:${bin}`, source], { windowsHide: true }); }
  finally { rmSync(source); }
  return bin;
}

/** 显式允许上面的无隔离命令替身。只能用于编排测试，不能验证沙箱拒绝读取或联网限制。 */
export function mockSandboxOptions(dir: string): Partial<OpenDotsOptions> {
  return {
    codexBinary: mockSandboxBinary(dir),
    ...(process.platform === "win32" ? { windowsSandboxRuntime: (deps) => ({ ...mockWindowsSandboxRuntime(deps), checkSandbox: async () => ({}) }) } : {}),
  };
}
