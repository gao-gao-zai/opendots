// SPDX-License-Identifier: GPL-3.0-or-later
// 清临时目录（m7-spec 3.6 `fs.pruneTmp`、4.4 第 3 步、D-170）：删本实例 `tmp/agents/`、`tmp/runs/` 下面
// 不在保留名单上的。名单由本机给（还没归档的 Agent、还在跑的检查）；这条连接上还在跑的进程用到的目录另外也留着。
// 不跟符号链接：`tmp/agents`、`tmp/runs` 本身必须是真目录，realpath 以后还在实例目录下面；下面的条目是链接就只删链接。
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { posix } from "node:path";
import { isInside } from "./layout.ts";

export interface PruneInput {
  instanceDir: string;
  tmpAgents: string;
  tmpRuns: string;
  keep: { agents: readonly string[]; runs: readonly string[] };
  /** 这条连接上还在用的目录（运行的 cwd、scratch），在它们上面或下面的都不删。 */
  inUse: readonly string[];
}

export interface PruneResult {
  removed: string[];
  failed: string[];
}

async function pruneOne(base: string, label: string, keep: ReadonlySet<string>, input: PruneInput, out: PruneResult): Promise<void> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  const st = await lstat(base);
  if (!st.isDirectory()) throw new Error(`${base} 不是目录`);
  const realInstance = await realpath(input.instanceDir);
  const realBase = await realpath(base);
  if (realBase !== posix.join(realInstance, posix.relative(input.instanceDir, base))) throw new Error(`${base} 经过了符号链接`);
  for (const name of (await readdir(base)).sort()) {
    if (keep.has(name)) continue;
    const p = posix.join(base, name);
    if (input.inUse.some((u) => u === p || isInside(p, u) || isInside(u, p))) continue;
    try {
      await rm(p, { recursive: true, force: true });
      out.removed.push(`${label}/${name}`);
    } catch {
      out.failed.push(`${label}/${name}`);
    }
  }
}

export async function pruneTmp(input: PruneInput): Promise<PruneResult> {
  const out: PruneResult = { removed: [], failed: [] };
  await pruneOne(input.tmpAgents, "agents", new Set(input.keep.agents), input, out);
  await pruneOne(input.tmpRuns, "runs", new Set(input.keep.runs), input, out);
  return out;
}
