// SPDX-License-Identifier: MIT
// Shared test utilities: no SDK load and no GPL platform imports.
import fs from "node:fs";
import path from "node:path";

export async function bounded<T>(operation: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超过 ${ms}ms`)), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export function isolatedEnv(home: string): Record<string, string> {
  const temporary = path.join(home, "tmp");
  fs.mkdirSync(temporary, { recursive: true });
  const env: Record<string, string> = { HOME: home, USERPROFILE: home, LANG: "C.UTF-8", TMP: temporary, TEMP: temporary, TMPDIR: temporary,
    XDG_CACHE_HOME: path.join(home, "cache"), APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") };
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    env.SystemRoot = systemRoot;
    env.WINDIR = systemRoot;
    env.ComSpec = path.join(systemRoot, "System32", "cmd.exe");
    env.PATH = [path.dirname(process.execPath), path.join(systemRoot, "System32"), path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0")].join(path.delimiter);
  } else env.PATH = `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
  return env;
}
