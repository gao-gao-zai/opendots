// SPDX-License-Identifier: GPL-3.0-or-later
// `git status --porcelain -uall -z` 的解析（6.3、6.7）。
import type { GitRepo } from "./git.ts";

export interface StatusEntry {
  /** 暂存区一侧的状态（`?` 为未跟踪，`!` 为被忽略）。 */
  x: string;
  /** 工作目录一侧的状态。 */
  y: string;
  path: string;
  /** 改名或复制前的路径。 */
  origPath: string | null;
}

/** 格式：`XY PATH\0`；改名/复制时紧跟 `ORIG_PATH\0`。 */
export function parseStatusZ(out: string): StatusEntry[] {
  const fields = out.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i] ?? "";
    if (f.length < 4) continue;
    const x = f[0] ?? " ";
    const y = f[1] ?? " ";
    const p = f.slice(3);
    let origPath: string | null = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      origPath = fields[i + 1] ?? null;
      i++;
    }
    entries.push({ x, y, path: p, origPath });
  }
  return entries;
}

export interface StatusOptions {
  /** 默认 all（未跟踪的目录展开成文件）。 */
  untracked?: "all" | "no";
  /** 默认 true：改名拆成删除加新增。 */
  noRenames?: boolean;
}

export async function gitStatus(repo: GitRepo, opts: StatusOptions = {}): Promise<StatusEntry[]> {
  const args = ["status", "--porcelain=v1", "-z", opts.untracked === "no" ? "--untracked-files=no" : "-uall"];
  if (opts.noRenames ?? true) args.push("--no-renames");
  // 只读：不顺手刷新、写回索引
  const out = await repo.out(args, { env: { GIT_OPTIONAL_LOCKS: "0" } });
  return parseStatusZ(out);
}

/** 状态里涉及的所有路径（改名的两边都算）。 */
export function statusPaths(entries: readonly StatusEntry[]): string[] {
  const s = new Set<string>();
  for (const e of entries) {
    s.add(e.path);
    if (e.origPath) s.add(e.origPath);
  }
  return [...s];
}

/** 按 NUL 分隔的输出拆成列表（去掉空项）。 */
export function splitZ(out: string): string[] {
  return out.split("\0").filter((x) => x !== "");
}

/** 未跟踪、也没被忽略的文件（检查产物的快照，6.4）。 */
export async function untrackedFiles(repo: GitRepo): Promise<string[]> {
  return splitZ(await repo.out(["ls-files", "-z", "--others", "--exclude-standard"])).sort();
}
