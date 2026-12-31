// SPDX-License-Identifier: GPL-3.0-or-later
import { resolveAgyBinary } from "@opendots/adapter-antigravity";
import { readCodexQuota, type ProbeSpawn } from "@opendots/adapter-codex";
import type { AgentRuntime, QuotaWindow } from "@opendots/contracts";
import { antigravityWindows, codexWindows } from "./windows.ts";

export class UnsupportedQuota extends Error {}

interface LocalCli {
  verification?: Parameters<typeof readCodexQuota>[2];
  spawn: ProbeSpawn;
  env: Record<string, string>;
  binary: string | null;
  platform: NodeJS.Platform;
  sandbox: "mxc" | "elevated" | null;
}

// No shell or user-supplied arguments. Managed probe processes are also tracked during shutdown.
function agy(cli: LocalCli, binary: string, args: string[], signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = cli.spawn(binary, args, { env: cli.env });
    let output = "";
    const fail = () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("额度命令未完成"));
    };
    const abort = () => {
      fail();
      child.kill();
    };
    signal.addEventListener("abort", abort, { once: true });
    const collect = (chunk: string | Buffer) => {
      if (output.length > 512_000) return;
      output += String(chunk);
      if (output.length > 512_000) abort();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", args[0] === "--help" ? collect : () => {});
    child.on("error", fail);
    child.on("exit", code => {
      signal.removeEventListener("abort", abort);
      if (code === 0) resolve(output);
      else fail();
    });
    child.stdin.end();
  });
}

export async function readLocalQuota(kind: AgentRuntime["kind"], cli: LocalCli, signal: AbortSignal): Promise<QuotaWindow[]> {
  if (kind === "codex") {
    const result = await readCodexQuota({
      spawn: cli.spawn, env: cli.env, codexBinary: cli.binary ?? "codex",
      platform: cli.platform, windowsSandbox: cli.sandbox,
    }, signal, cli.verification);
    return codexWindows(result);
  }
  if (kind !== "antigravity") throw new UnsupportedQuota();
  const binary = resolveAgyBinary(cli.binary, { env: cli.env, platform: cli.platform });
  // Old versions can interpret positional arguments as a prompt. Never try the command speculatively.
  const help = await agy(cli, binary, ["--help"], signal);
  if (!/^[ \t]+(?:agy[ \t]+)?usage(?:[ \t]|$)/m.test(help.replace(/\x1b\[[\d;]*m/g, ""))) throw new UnsupportedQuota();
  return antigravityWindows(JSON.parse(await agy(cli, binary, ["usage", "--json"], signal)));
}
