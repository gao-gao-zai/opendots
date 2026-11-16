// SPDX-License-Identifier: GPL-3.0-or-later
// 清除泄露时重建记忆仓库（m3-spec 3.7）。清除不经过命令，没有地方排动作，所以 purgeLeakEverywhere 在这里同步重建、
// 占着每个仓库的锁（memory.commit 等它）；下次启动时也用它把上次没重建完的做完（MemoryRepoWriter.purgePending）。
import type { Db } from "../db/database.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { isMemoryScope } from "./paths.ts";
import type { MemoryRepoWriter, RepoCommitResult } from "./repo.ts";

export interface PurgeRebuildOutcome {
  /** 重建成功的仓库数。 */
  rebuilt: number;
  /** 重建失败的仓库和原因（它们还记在 purge-pending 里，之后会接着重建）。 */
  failed: Array<{ scope: string; error: string }>;
}

/**
 * 重建 scopes 和"之前没重建完"的所有仓库。一个失败不影响其余的：接着做完别的，失败的留在 purge-pending 里。
 * 每重建好一个，就把新的 headOid 记进读模型和事件（recordRepoRebuild）。
 */
export async function rebuildReposAfterPurge(db: Db, writer: MemoryRepoWriter, scopes: ReadonlySet<string>): Promise<PurgeRebuildOutcome> {
  const all = [...new Set([...scopes, ...writer.purgePending()])].filter(isMemoryScope).sort();
  const out: PurgeRebuildOutcome = { rebuilt: 0, failed: [] };
  for (const scope of all) {
    try {
      const r = await writer.rebuild(scope);
      recordRepoRebuild(db, scope, r);
      out.rebuilt++;
    } catch (e) {
      out.failed.push({ scope, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

/**
 * 重建后提交的哈希变了：MemoryRepo 的 committedRev、headOid 在读模型里改掉，同时改写这个仓库最后一条 memory_repo.updated 事件
 * （3.7"在 secret.purge_leak 的同一批改写里更新"），按事件重建读模型时也是新的哈希，不会回到已经不存在的提交。
 * 读模型里没有这个仓库时什么都不做。
 */
export function recordRepoRebuild(db: Db, scope: string, r: RepoCommitResult): void {
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  db.tx(() => {
    const repo = store.get("memoryRepos", scope);
    if (!repo) return;
    const patch = { committedRev: r.committedRev, headOid: r.headOid, lastError: null };
    projector.upsert("memoryRepos", { ...repo, ...patch });
    const ev = db.get<{ sequence: number; payload_json: string }>(
      "SELECT sequence, payload_json FROM events WHERE event_type = 'memory_repo.updated' AND json_extract(payload_json, '$.id') = ? ORDER BY sequence DESC LIMIT 1",
      scope,
    );
    if (!ev) return;
    const payload = JSON.parse(ev.payload_json) as Record<string, unknown>;
    db.run("UPDATE events SET payload_json = ? WHERE sequence = ?", JSON.stringify({ ...payload, ...patch }), Number(ev.sequence));
  });
}
