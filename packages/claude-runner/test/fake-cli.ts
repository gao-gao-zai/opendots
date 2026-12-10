// SPDX-License-Identifier: MIT
// A version-only executable: never loads the SDK or contacts a model.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function writeFakeCli(file: string, checkEnv = false): void {
  if (process.platform !== "win32") {
    fs.writeFileSync(file, `#!/bin/sh\n${checkEnv ? '[ "$PATH" = "/marker" ] && [ "$DISABLE_AUTOUPDATER" = "1" ] || { echo x; exit 0; }\n' : ""}echo '2.1.326 (Claude Code)'\n`, { mode: 0o755 });
    return;
  }
  const system = process.env.SystemRoot ?? "C:\\Windows";
  const csc = ["Framework64", "Framework"].map(dir => path.join(system, "Microsoft.NET", dir, "v4.0.30319", "csc.exe")).find(file => fs.existsSync(file));
  if (!csc) throw new Error("test fake CLI requires the Windows .NET Framework compiler");
  const source = `${file}.cs`;
  fs.writeFileSync(source, `using System; class FakeCli { static void Main() { Console.WriteLine(${checkEnv ? 'Environment.GetEnvironmentVariable("PATH") == "/marker" && Environment.GetEnvironmentVariable("DISABLE_AUTOUPDATER") == "1" ? "2.1.326 (Claude Code)" : "x"' : '"2.1.326 (Claude Code)"'}); } }`);
  try { execFileSync(csc, ["/nologo", "/target:exe", `/out:${file}`, source], { windowsHide: true }); }
  finally { fs.rmSync(source); }
}
