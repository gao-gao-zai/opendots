// SPDX-License-Identifier: GPL-3.0-or-later
// Test-only process containment. Windows uses the server's suspended-start Job wrapper:
// the root cannot escape containment before assignment, and root exit does not orphan its children.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export async function bounded<T>(operation: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超过 ${ms}ms`)), ms);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

export async function spawnTestTree(input: {
  argv: [string, ...string[]]; cwd: string; env: Record<string, string>; dataDir: string; odjobPath?: string;
}) {
  let [file, ...args] = input.argv;
  let env = input.env;
  if (process.platform === "win32") {
    const [{ createOdjobProvider, odjobEnv }, { windowsJoin }] = await Promise.all([
      import("../../../server/src/process/windows.ts"),
      import("../../../server/src/process/quote.ts"),
    ]);
    file = await createOdjobProvider({ dataDir: input.dataDir, hostEnv: input.env, odjobPath: input.odjobPath })();
    args = ["run", `Local\\opendots-test-tree-${randomUUID()}`];
    env = odjobEnv(input.env, input.env, windowsJoin(input.argv));
  }
  // On Windows child is odjob, whose only Job handle kills the entire tree on close.
  // On POSIX its PID is the independent process group, including after root exit.
  const child = spawn(file, args, { cwd: input.cwd, env, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    // Drain stdout/stderr before callers inspect Vitest's final passed-count summary.
    child.once("close", resolve);
  });
  const terminate = async () => {
    if (child.pid !== undefined) {
      if (process.platform === "win32") {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      } else {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
    await bounded(exited, 10_000, "等待隔离进程树退出");
  };
  return { child, exited, terminate };
}
