// SPDX-License-Identifier: GPL-3.0-or-later
// `git worktree list --porcelain -z` 的解析。单独一个文件、不碰文件系统：服务器上的助手（ws.removeWorktreeDir，m7-spec 6.2）也用它。

export interface WorktreeEntry {
  path: string;
  head: string | null;
  /** 签出的分支（refs/heads/...）；分离 HEAD 时为 null。 */
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

/** 解析 `git worktree list --porcelain -z`。 */
export function parseWorktreeListZ(out: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let cur: WorktreeEntry | null = null;
  for (const field of out.split("\0")) {
    if (field === "") {
      if (cur) entries.push(cur);
      cur = null;
      continue;
    }
    const sp = field.indexOf(" ");
    const key = sp < 0 ? field : field.slice(0, sp);
    const val = sp < 0 ? "" : field.slice(sp + 1);
    if (key === "worktree") {
      if (cur) entries.push(cur);
      cur = { path: val, head: null, branch: null, bare: false, detached: false, locked: false, prunable: false };
      continue;
    }
    if (!cur) continue;
    if (key === "HEAD") cur.head = val;
    else if (key === "branch") cur.branch = val;
    else if (key === "bare") cur.bare = true;
    else if (key === "detached") cur.detached = true;
    else if (key === "locked") cur.locked = true;
    else if (key === "prunable") cur.prunable = true;
  }
  if (cur) entries.push(cur);
  return entries;
}
