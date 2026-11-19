// SPDX-License-Identifier: GPL-3.0-or-later
// 启动时建密钥库之前的两步（m5-spec 9.9 第 2 步：开库、迁移、投影 → 处理 .next → 核对 keyId → 建密钥库），同步做：
// - recoverNextFile：上次切换留下的 `<主密钥文件>.next`，按 9.8 的表三方核对（主密钥文件、.next、库里记的 keyId）；
// - checkVaultKey：主密钥文件的 keyId 和库里记的核对（9.6）：库里有密钥而对不上就拒绝启动，什么都不改；
//   要补记的（升级后第一次、库里没有密钥时换了 keyId、改名之后 vault.record 之前崩溃）交给启动第 6 步提交 vault.record。
import { statSync, unlinkSync } from "node:fs";
import type { VaultMode, VaultState } from "@opendots/contracts";
import { MASTER_KEY_ENV } from "../runtime/master-key.ts";
import { VaultStateError } from "./errors.ts";
import { describeKeyFile, KDF_LIMITS, nextFileOf, readKeyFile, removeNextFile, replaceWithNextSync, type KdfLimits } from "./key-file.ts";

export type NextRecovery =
  | { action: "none" }
  | { action: "renamed"; keyId: string }
  | { action: "discarded"; reason: "uncommitted" | "no_key_id" | "empty" };

/** 三方都对不上（9.8 表的最后一行）：两个文件都不动，拒绝启动。 */
export class VaultRecoveryError extends VaultStateError {
  constructor(keyFile: string, ids: { file: string | null; next: string | null; db: string | null }, problems: string[]) {
    super(
      "internal",
      `上次切换主密钥留下的 ${nextFileOf(keyFile)} 和主密钥文件 ${keyFile} 都不是数据库里记的那一把` +
        `（主密钥文件 ${ids.file ?? "读不出"}，.next ${ids.next ?? "读不出"}，数据库 ${ids.db ?? "没有"}）。` +
        `这不该出现。OpenDots 拒绝启动，两个文件都没有动。` +
        (problems.length > 0 ? `读文件时的问题：${problems.join("；")}。` : "") +
        `找到对的主密钥文件后，设环境变量 ${MASTER_KEY_ENV} 指向它，或者把它放到 ${keyFile}，再启动。`,
    );
    this.name = "VaultRecoveryError";
  }
}

/** 主密钥文件和库里记的 keyId 对不上，库里又有密钥（9.6）。 */
export class VaultKeyMismatchError extends VaultStateError {
  constructor(keyFile: string, fileKeyId: string, dbKeyId: string, storedSecrets: number, candidates: readonly string[]) {
    super(
      "internal",
      `主密钥文件 ${keyFile} 的编号是 ${fileKeyId}，数据库里记的是 ${dbKeyId}，库里已有 ${storedSecrets} 个密钥：这把主密钥不是加密它们的那一把。` +
        `OpenDots 拒绝启动，什么都没有改。` +
        (candidates.length > 0 ? `配置目录里现有的主密钥文件：${candidates.join("、")}。` : "") +
        `找到对的那一份后，设环境变量 ${MASTER_KEY_ENV} 指向它（或者把它放到 ${keyFile}）再启动。`,
    );
    this.name = "VaultKeyMismatchError";
  }
}

function keyIdIn(path: string, limits: KdfLimits): { keyId: string | null; problem: string | null } {
  try {
    const f = readKeyFile(path, limits);
    if (!f) return { keyId: null, problem: `${path} 不存在` };
    const { keyId } = describeKeyFile(f);
    if (f.kind === "raw") f.key.fill(0);
    return { keyId, problem: null };
  } catch (e) {
    return { keyId: null, problem: (e as Error).message };
  }
}

export interface RecoverNextInput {
  keyFile: string;
  /** 库里记的 keyId（platform_state 的 vault 行）；没有为 null。 */
  dbKeyId: string | null;
  limits?: KdfLimits;
  logger?: { info(message: string, data?: Record<string, unknown>): void; warn(message: string, data?: Record<string, unknown>): void };
  platform?: NodeJS.Platform;
  rename?: (from: string, to: string) => void;
}

/** m5-spec 9.8 的表。`.next` 不存在就什么都不做。 */
export function recoverNextFile(input: RecoverNextInput): NextRecovery {
  const next = nextFileOf(input.keyFile);
  const limits = input.limits ?? KDF_LIMITS;
  let size: number;
  try {
    size = statSync(next).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { action: "none" };
    throw e;
  }
  // 空文件不可能是写好的 .next（写的时候先写满、fsync，才往下做），也就不可能被提交过
  if (size === 0) {
    unlinkSync(next);
    input.logger?.warn("删掉了一个空的主密钥 .next 文件", { file: next });
    return { action: "discarded", reason: "empty" };
  }
  // 库里没有 keyId：从来没提交过轮换（库已经打开、投影完，读到的确实是"没有"）
  if (input.dbKeyId === null) {
    removeNextFile(input.keyFile);
    input.logger?.warn("上次的切换没有完成（库里还没有主密钥编号），删掉了留下的 .next", { file: next });
    return { action: "discarded", reason: "no_key_id" };
  }
  const file = keyIdIn(input.keyFile, limits);
  // 库 = 文件：轮换没提交，或者改口令、切回默认还没改名。口令和模式都还是原来的。
  if (file.keyId === input.dbKeyId) {
    removeNextFile(input.keyFile);
    input.logger?.warn("上次的切换没有完成：口令和模式都还是原来的，删掉了留下的 .next", { file: next });
    return { action: "discarded", reason: "uncommitted" };
  }
  const nx = keyIdIn(next, limits);
  // 库 = .next ≠ 文件：轮换已经提交，改名没做
  if (nx.keyId === input.dbKeyId) {
    replaceWithNextSync(input.keyFile, { ...(input.platform ? { platform: input.platform } : {}), ...(input.rename ? { rename: input.rename } : {}) });
    input.logger?.info("上次的轮换已经提交、主密钥文件还没换：已经换上", { file: input.keyFile, keyId: nx.keyId });
    return { action: "renamed", keyId: nx.keyId };
  }
  throw new VaultRecoveryError(input.keyFile, { file: file.keyId, next: nx.keyId, db: input.dbKeyId }, [file.problem, nx.problem].filter((p): p is string => p !== null));
}

/** 启动第 6 步要补记的 vault.record。 */
export type PendingVaultRecord =
  | { kind: "none" }
  | { kind: "record"; keyId: string; mode: VaultMode; reason: string }
  /** 升级后第一次启动（库里还没有 keyId）：能解开所有密钥（或者一个都没有）时才记下。 */
  | { kind: "record_if_decryptable"; keyId: string; mode: VaultMode };

export interface CheckVaultKeyInput {
  keyFile: string;
  /** 库里的 vault 行。 */
  dbState: VaultState | null;
  /** 主密钥文件的 keyId 和模式；文件不存在（马上新建一把）时为 null。 */
  file: { keyId: string; mode: VaultMode } | null;
  storedSecrets: number;
  /** 报错时列出配置目录里现有的主密钥文件。 */
  candidates: () => readonly string[];
}

/** m5-spec 9.6 的启动核对。对不上而库里有密钥时抛 VaultKeyMismatchError。 */
export function checkVaultKey(input: CheckVaultKeyInput): PendingVaultRecord {
  const f = input.file;
  if (!f) return { kind: "none" };
  const db = input.dbState;
  if (!db || db.keyId === null) return { kind: "record_if_decryptable", keyId: f.keyId, mode: f.mode };
  if (db.keyId !== f.keyId) {
    if (input.storedSecrets > 0) throw new VaultKeyMismatchError(input.keyFile, f.keyId, db.keyId, input.storedSecrets, input.candidates());
    // 库里一个密钥都没有：换成新的 keyId 记下，照常启动
    return { kind: "record", keyId: f.keyId, mode: f.mode, reason: "record" };
  }
  // 改名之后、vault.record 之前崩溃：文件已经是新格式，库里记的模式还是旧的。以文件为准。
  if (db.mode !== f.mode) return { kind: "record", keyId: f.keyId, mode: f.mode, reason: "recovered" };
  return { kind: "none" };
}
