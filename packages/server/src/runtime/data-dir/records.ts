// SPDX-License-Identifier: GPL-3.0-or-later
// 搬家记录（m5-spec 10.3 第 3 步）：`<配置目录>/relocations/<moveId>.json`。状态 copying → verified → switched → done，
// 失败或取消是 failed（写原因）。下次启动先看没做完的（不是 done、failed 的，10.1 第 0 步、10.6）。
import { readdirSync, readFileSync } from "node:fs";
import { DataDirStartupError, pathFor, RELOCATIONS_DIR, writeFileAtomic } from "./location.ts";

export type RelocationState = "copying" | "verified" | "switched" | "done" | "failed";

export interface RelocationRecord {
  version: 1;
  moveId: string;
  from: string;
  to: string;
  state: RelocationState;
  /** failed 的原因。 */
  reason: string | null;
  createdAt: string;
  updatedAt: string;
  /** 第 5 步放过去的主密钥（没设 OPENDOTS_MASTER_KEY_FILE 时）：from 是旧位置，to 是新位置。没动为 null。 */
  masterKey: { from: string; to: string } | null;
  /** 目标目录是不是 OpenDots 建的（静默以后建目标时记下；回滚时只有是我们建的才删目录）。还没建、不知道时没有这一项。 */
  createdTarget?: boolean;
}

const STATES: readonly RelocationState[] = ["copying", "verified", "switched", "done", "failed"];

export function recordsDir(configDir: string, platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).join(configDir, RELOCATIONS_DIR);
}

export function recordFile(configDir: string, moveId: string, platform: NodeJS.Platform = process.platform): string {
  if (!/^[A-Za-z0-9_-]+$/.test(moveId)) throw new Error(`搬家编号 ${moveId} 不合法`);
  return pathFor(platform).join(recordsDir(configDir, platform), `${moveId}.json`);
}

function parseRecord(file: string, raw: string): RelocationRecord {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new DataDirStartupError(`搬家记录 ${file} 不是有效的 JSON，OpenDots 不知道上次搬家做到了哪一步，没有启动。看一下里面的内容再处理。`);
  }
  const r = v as Partial<RelocationRecord> | null;
  if (!r || typeof r !== "object" || typeof r.moveId !== "string" || typeof r.from !== "string" || typeof r.to !== "string" || !STATES.includes(r.state as RelocationState)) {
    throw new DataDirStartupError(`搬家记录 ${file} 的内容认不出来，OpenDots 没有启动。`);
  }
  return {
    version: 1,
    moveId: r.moveId,
    from: r.from,
    to: r.to,
    state: r.state as RelocationState,
    reason: typeof r.reason === "string" ? r.reason : null,
    createdAt: typeof r.createdAt === "string" ? r.createdAt : "",
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : "",
    masterKey: r.masterKey && typeof r.masterKey.from === "string" && typeof r.masterKey.to === "string" ? { from: r.masterKey.from, to: r.masterKey.to } : null,
    ...(typeof r.createdTarget === "boolean" ? { createdTarget: r.createdTarget } : {}),
  };
}

export function readRecord(configDir: string, moveId: string, platform: NodeJS.Platform = process.platform): RelocationRecord | null {
  const file = recordFile(configDir, moveId, platform);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return parseRecord(file, raw);
}

export function writeRecord(configDir: string, rec: RelocationRecord, platform: NodeJS.Platform = process.platform): void {
  writeFileAtomic(recordFile(configDir, rec.moveId, platform), `${JSON.stringify(rec, null, 2)}\n`, { platform });
}

/** 改状态（和别的字段）再写回去。 */
export function updateRecord(configDir: string, rec: RelocationRecord, patch: Partial<RelocationRecord>, now: string, platform: NodeJS.Platform = process.platform): RelocationRecord {
  const next = { ...rec, ...patch, updatedAt: now };
  writeRecord(configDir, next, platform);
  return next;
}

/** 全部搬家记录，按建的时间排（同一时间按编号）。目录不在就是没有。 */
export function listRecords(configDir: string, platform: NodeJS.Platform = process.platform): RelocationRecord[] {
  const dir = recordsDir(configDir, platform);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: RelocationRecord[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const file = pathFor(platform).join(dir, n);
    out.push(parseRecord(file, readFileSync(file, "utf8")));
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.moveId.localeCompare(b.moveId));
}

/** 没做完的：不是 done、failed 的。 */
export function unfinishedRecords(configDir: string, platform: NodeJS.Platform = process.platform): RelocationRecord[] {
  return listRecords(configDir, platform).filter((r) => r.state !== "done" && r.state !== "failed");
}
