// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆存储测试共用的小工具（不是测试文件）：临时目录、内存库、按事件写出记忆和写入记录（和命令总线一样先追加再投影）。
// 所有路径都在 mkdtemp 建的临时目录里；HOME 指向临时目录，测试结束核对它还是空的（isomorphic-git 不该碰主目录）。
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROFILE_SCOPE, type EventBody, type Memory, type MemoryContent, type MemoryRepo, type MemoryWrite, type MemoryWriteOp } from "@opendots/contracts";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";

let seq = 0;
/** 一个合法的平台编号（小写 uuid 的样子）。 */
export function fakeId(prefix: "dot" | "mem" | "mwr"): string {
  seq += 1;
  const n = seq.toString(16).padStart(12, "0");
  return `${prefix}_0193aaaa-bbbb-7ccc-8ddd-${n}`;
}

/** 第 i 秒的时间（递增，git 的时间精确到秒）。 */
export function at(i: number): string {
  return new Date(Date.UTC(2026, 10, 17, 1, 0, 0) + i * 1000).toISOString();
}

export function content(o: Partial<MemoryContent> = {}): MemoryContent {
  return { type: "preference", title: "提交信息用中文", description: "用户要求 commit message 用中文", body: "所有提交说明用中文、祈使句。", origin: "user", originRef: null, ...o };
}

function contentOf(m: Memory, c: Partial<MemoryContent> = {}): MemoryContent {
  return content({ type: m.type, title: m.title, description: m.description, body: m.body, origin: m.origin, originRef: m.originRef, ...c });
}

export interface TestEnv {
  root: string;
  memoryDir: string;
  home: string;
  db: Db;
  store: SqliteStore;
  emit: (...bodies: EventBody[]) => void;
  cleanup: () => void;
}

/** 临时目录 + 一个跑过迁移的库。dbFile 给了时用文件库（清除泄露要查库文件），否则用内存库。 */
export function makeEnv(opts: { fileDb?: boolean } = {}): TestEnv {
  const root = mkdtempSync(join(tmpdir(), "od-mem-"));
  const home = join(root, "home");
  const db = openDatabase(opts.fileDb ? join(root, "opendots.db") : ":memory:");
  const projector = new Projector(db);
  let n = 0;
  const emit = (...bodies: EventBody[]) =>
    db.tx(() => {
      for (const body of bodies) projector.apply(appendEvent(db, { eventId: `evt_t${++n}`, body, commandId: null, occurredAt: at(n) }));
    });
  return {
    root,
    memoryDir: join(root, "memory"),
    home,
    db,
    store: new SqliteStore(db),
    emit,
    cleanup: () => {
      db.close();
      // 固定的临时目录（mkdtemp 建的）
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** HOME 指到临时目录里一个空目录，返回恢复函数和核对函数。 */
export function isolateHome(home: string): { restore: () => void; untouched: () => boolean } {
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, USERPROFILE: process.env.USERPROFILE };
  rmSync(home, { recursive: true, force: true });
  // mkdirSync 不需要：没有建出来就说明没人写
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  process.env.USERPROFILE = home;
  return {
    restore: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
    untouched: () => {
      try {
        return readdirSync(home).length === 0;
      } catch {
        return true;
      }
    },
  };
}

/** 按顺序记写入：自己算 rev、prevWriteId、记忆的版本，再按事件写进读模型（memory.updated、memory_write.recorded、memory_repo.updated）。 */
export class History {
  readonly writes: MemoryWrite[] = [];
  readonly memories = new Map<string, Memory>();
  private rev = new Map<string, number>();
  private last = new Map<string, string>();
  private clock = 0;

  private readonly env: Pick<TestEnv, "emit">;

  constructor(env: Pick<TestEnv, "emit">) {
    this.env = env;
  }

  private record(scope: string, memoryId: string | null, op: MemoryWriteOp, after: MemoryWrite["after"], o: Partial<MemoryWrite> = {}): MemoryWrite {
    const rev = (this.rev.get(scope) ?? 0) + 1;
    this.rev.set(scope, rev);
    const key = memoryId ?? scope;
    const w: MemoryWrite = {
      id: fakeId("mwr"),
      scope,
      rev,
      memoryId,
      op,
      by: "dot",
      byDotId: scope === PROFILE_SCOPE ? null : scope,
      reason: `第 ${rev} 次写入的理由`,
      revertOf: null,
      prevWriteId: this.last.get(key) ?? null,
      after,
      commandId: `cmd:test:${rev}`,
      at: at(++this.clock),
      ...o,
    };
    this.last.set(key, w.id);
    this.writes.push(w);
    const repo: MemoryRepo = { id: scope, headRev: rev, committedRev: 0, headOid: null, lastError: null, updatedAt: w.at };
    const bodies: EventBody[] = [{ type: "memory_write.recorded", payload: w }, { type: "memory_repo.updated", payload: repo }];
    if (memoryId) {
      const prev = this.memories.get(memoryId);
      const c = after && "type" in after ? after : prev!;
      const m: Memory = {
        type: c.type,
        title: c.title,
        description: c.description,
        body: c.body,
        origin: c.origin,
        originRef: c.originRef,
        id: memoryId,
        dotId: scope,
        rev: (prev?.rev ?? 0) + 1,
        status: op === "delete" ? "deleted" : "live",
        createdAt: prev?.createdAt ?? w.at,
        updatedAt: w.at,
        createdBy: prev?.createdBy ?? w.by,
        updatedBy: w.by,
        lastWriteId: w.id,
      };
      this.memories.set(memoryId, m);
      bodies.unshift({ type: "memory.updated", payload: m });
    }
    this.env.emit(...bodies);
    return w;
  }

  create(dotId: string, c: Partial<MemoryContent> = {}, o: Partial<MemoryWrite> = {}): string {
    const id = o.memoryId ?? fakeId("mem");
    this.record(dotId, id, "create", content(c), o);
    return id;
  }

  update(memoryId: string, c: Partial<MemoryContent>, o: Partial<MemoryWrite> = {}): MemoryWrite {
    const m = this.memories.get(memoryId)!;
    return this.record(m.dotId, memoryId, "update", contentOf(m, c), o);
  }

  delete(memoryId: string, o: Partial<MemoryWrite> = {}): MemoryWrite {
    return this.record(this.memories.get(memoryId)!.dotId, memoryId, "delete", null, o);
  }

  restore(memoryId: string, o: Partial<MemoryWrite> = {}): MemoryWrite {
    const m = this.memories.get(memoryId)!;
    return this.record(m.dotId, memoryId, "restore", contentOf(m), o);
  }

  profile(body: string, o: Partial<MemoryWrite> = {}): MemoryWrite {
    return this.record(PROFILE_SCOPE, null, "profile", { body }, { by: "user", byDotId: null, ...o });
  }
}
