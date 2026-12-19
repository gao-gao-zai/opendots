// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库（D-134、m5-spec 9.5）：主密钥（DEK）在内存里，secrets 表里是密文。状态有 locked、unlocked、busy（正在切换）。
// 读、加密、脱敏的接口和原来的 FileSecretVault 一样（vault.ts 把 FileSecretVault 指向这个类）。
//
// - 默认模式：主密钥文件是 32 字节的 DEK，建好就是 unlocked。
// - 口令模式：文件里是包装过的 DEK，建好是 locked，unlock(口令) 之后才有 DEK（9.10：同一时刻只算一次 Argon2，错满 3 次后加倍等待）。
// - 切换（9.7）：轮换主密钥（默认 → 口令也是轮换）、改口令、切回默认；忘了口令时重置（9.11，只在锁定时）。
//   都先独占写 `<主密钥文件>.next`，提交内部命令，再改名替换；中途崩溃由启动时的 recoverNextFile（recovery.ts）收拾。
//
// 锁定时（9.9 的兜底）：redact（命令入库前的脱敏）抛 VaultLockedError，总线拒绝这条命令；encrypt、reveal 也抛；
// redactText（日志、崩溃日志）和 values()（流式输出）不抛，原样返回（只换平台令牌）或返回空：锁定时内存里没有任何密钥值。
// 解开的密钥值缓存在内存里给脱敏用；订阅了事件流时，收到 secret.updated 就让缓存失效，没订阅时每次都重新读表。
import { randomUUID } from "node:crypto";
import type { Command, CommandBodyInput, EventBody, StoredEvent, VaultMode, VaultState } from "@opendots/contracts";
import type { Db } from "../db/database.ts";
import type { CommandSink, EventFeed, SecretVault } from "../types.ts";
import { decryptValue, defaultCipher, encryptValue, freshMasterKey, loadOrCreateMasterKey, type CipherFactory, type RandomBytes } from "./crypto.ts";
import { RetryLaterError, VaultBusyError, VaultLockedError, VaultStateError, WrongPassphraseError } from "./errors.ts";
import {
  KDF_DEFAULTS,
  KDF_LIMITS,
  keyIdOf,
  nodeArgon2id,
  passphraseProblem,
  readKeyFile,
  removeNextFile,
  replaceWithNext,
  serializeHeader,
  unwrapKey,
  wrapKey,
  writeNextFile,
  type Argon2Fn,
  type KdfLimits,
  type KdfParams,
  type ParsedKeyFile,
  type PassphraseHeader,
} from "./key-file.ts";
import { createRedactor, type Redactor, type SecretValue } from "./redact.ts";

export type VaultStatus = "locked" | "unlocked" | "busy";

/** 解锁时口令的最大字节数：设口令时最多 1024 字节（9.4），再长的一定不对，不去算 Argon2。 */
const MAX_PASSPHRASE_INPUT_BYTES = 4096;
/** 错满几次开始等（9.10）。 */
const FREE_ATTEMPTS = 3;
const MAX_WAIT_MS = 60_000;
/** 错满几次发通知、记警告（9.10）。 */
export const UNLOCK_FAILURE_ALERT = 5;
/** 轮换时密钥名的集合中途变了（决策函数拒绝）：整个重来几次。 */
const REKEY_ATTEMPTS = 3;

export interface VaultLogger {
  info?(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: unknown): void;
}

export interface VaultManagerOptions {
  /** 主密钥文件（Paths.masterKeyFile）。 */
  keyFile: string;
  db: Db;
  /** 订阅它来让缓存失效。 */
  feed?: EventFeed;
  /** 切换、重置、补记时提交内部命令（vault.rekey、vault.reset、vault.record）。不给就不能切换。 */
  sink?: CommandSink;
  randomBytes?: RandomBytes;
  logger?: VaultLogger;
  /**
   * 启动时读到的主密钥文件（createOpenDots 处理过 .next、核对过 keyId 之后读的）。原始格式的 key 归密钥库管。
   * 不给时照老办法：读主密钥文件，没有就新建一把原始格式的。
   */
  file?: ParsedKeyFile;
  /** 同进程重启时交过来的、已经解开的主密钥（口令模式下不用再输口令，m5-spec 10.3 第 8 步）。归密钥库管：对不上就清零。 */
  unlockedKey?: Buffer | null;
  /** Argon2id 的实现和参数（测试用小参数、放宽范围）。 */
  kdf?: { params?: KdfParams; limits?: KdfLimits; argon2?: Argon2Fn };
  /** 毫秒时钟（解锁的等待时间用）。 */
  nowMs?: () => number;
  /** 提交命令的时间。 */
  nowIso?: () => string;
  platform?: NodeJS.Platform;
  rename?: (from: string, to: string) => void;
  sleep?: (ms: number) => Promise<void>;
  cipher?: CipherFactory;
}

/** GET /api/vault 的内容（m5-spec 11.1）：不含盐、不含任何密钥材料。 */
export interface VaultInfo {
  mode: VaultMode;
  state: VaultStatus;
  keyFile: string;
  keyId: string | null;
  kdf: { alg: "argon2id"; memoryKiB: number; passes: number; parallelism: number } | null;
  failedAttempts: number;
  retryAfterMs: number;
  secretCount: number;
  /** 用现在的主密钥解不开的密钥名（升级后第一次启动时可能有，9.6）。锁定时为空。 */
  undecryptable: string[];
  /** 切到口令模式之前就有、之后还没更新过的密钥名（9.7"旧密文不清"）。 */
  notReplaced: string[];
  /** 切到口令模式之前就有、之后更新过的密钥名：网页标"已换"（9.7，审查 F-05）。 */
  replaced: string[];
  /** 这个 Node 支不支持 Argon2（9.3 的试算）；还没试过为 null。 */
  argon2Supported: boolean | null;
  /** 第 5 步改名没成（9.7）：内存里已经是新的主密钥，重启时会再试。 */
  renamePending: boolean;
  /** 上次启动时的口令错误次数（最近一条 vault.unlocked）。 */
  lastUnlockFailedAttempts: number | null;
  /** 启动时的提示（"上次的切换没有完成"之类，9.8）。 */
  notice: string | null;
}

export type VaultEvent = { type: "unlocked"; failedAttempts: number; via: "passphrase" | "reset" };

interface Loaded {
  values: SecretValue[];
  redactor: Redactor;
  undecryptable: string[];
}

const EMPTY_VALUES: readonly SecretValue[] = Object.freeze([]);
const LOCKED_REDACTOR = createRedactor([]);

export class VaultManager implements SecretVault {
  readonly keyFile: string;
  private readonly db: Db;
  private readonly sink: CommandSink | undefined;
  private readonly randomBytes: RandomBytes | undefined;
  private readonly logger: VaultLogger | undefined;
  private readonly unsubscribe: (() => void) | null;
  private readonly kdfParams: KdfParams;
  private readonly kdfLimits: KdfLimits;
  private readonly argon2: Argon2Fn;
  private readonly nowMs: () => number;
  private readonly nowIso: () => string;
  private readonly cipher: CipherFactory;
  private readonly replaceDeps: { platform?: NodeJS.Platform; rename?: (from: string, to: string) => void; sleep?: (ms: number) => Promise<void> };

  private modeValue: VaultMode;
  /** 口令模式的文件头（解锁、核对口令用）。 */
  private header: PassphraseHeader | null;
  /** 当前的主密钥；锁定时为 null。 */
  private current: Buffer | null = null;
  /** 轮换途中的后备（旧 DEK）：解密先试当前的，认证失败再试它（9.7 第 4 步）。 */
  private fallback: Buffer | null = null;
  private busyOp: string | null = null;
  private argonRunning = false;
  private failures = 0;
  private lastFailureMs = 0;
  private renamePendingValue = false;
  /** 重置途中：库里的旧密文都解不开，不记警告。 */
  private resetting = false;
  private loading = false;
  private argon2SupportedValue: boolean | null = null;
  private noticeValue: string | null = null;
  private cache: Loaded | null = null;
  private readonly listeners = new Set<(e: VaultEvent) => void>();
  /**
   * settle()、close() 之后为 true：不再开始新的解锁、切换、重置（maintenance，503）；
   * 正在算 Argon2 的（还没写任何文件）算完就放弃，把手上的密钥清零（审查 E1-KF-1）。
   */
  private closing = false;
  /** close() 之后为 true：主密钥已经清零，什么都不再装进来，也不再动主密钥文件（像崩溃一样留给下次启动收拾，9.8）。 */
  private closed = false;
  /** 正在写 .next、提交命令、改名的那一段（不能中途放弃，9.7 第 1～6 步）：settle() 等它做完。同一时刻最多一段。 */
  private committing: Promise<unknown> | null = null;

  constructor(opts: VaultManagerOptions) {
    this.keyFile = opts.keyFile;
    this.db = opts.db;
    this.sink = opts.sink;
    this.randomBytes = opts.randomBytes;
    this.logger = opts.logger;
    this.kdfParams = opts.kdf?.params ?? KDF_DEFAULTS;
    this.kdfLimits = opts.kdf?.limits ?? KDF_LIMITS;
    this.argon2 = opts.kdf?.argon2 ?? nodeArgon2id;
    this.nowMs = opts.nowMs ?? Date.now;
    this.nowIso = opts.nowIso ?? (() => new Date().toISOString());
    this.cipher = opts.cipher ?? defaultCipher;
    this.replaceDeps = {
      ...(opts.platform ? { platform: opts.platform } : {}),
      ...(opts.rename ? { rename: opts.rename } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    };
    const file: ParsedKeyFile = opts.file ?? readKeyFile(opts.keyFile, this.kdfLimits) ?? { kind: "raw", key: loadOrCreateMasterKey(opts.keyFile, opts.randomBytes) };
    const handed = opts.unlockedKey ?? null;
    if (file.kind === "raw") {
      this.modeValue = "default";
      this.header = null;
      this.current = file.key;
      handed?.fill(0);
    } else {
      this.modeValue = "passphrase";
      this.header = file.header;
      if (handed) {
        if (handed.length === 32 && keyIdOf(handed) === file.header.keyId) this.current = handed;
        else {
          handed.fill(0);
          this.logger?.warn("交过来的主密钥和主密钥文件对不上，要重新输口令解锁");
        }
      }
    }
    this.unsubscribe = opts.feed
      ? opts.feed.subscribe((e: StoredEvent) => {
          if (e.body.type === "secret.updated") this.cache = null;
        })
      : null;
  }

  // ---------- 状态 ----------

  status(): VaultStatus {
    if (!this.current) return "locked";
    return this.busyOp ? "busy" : "unlocked";
  }

  mode(): VaultMode {
    return this.modeValue;
  }

  isLocked(): boolean {
    return this.current === null;
  }

  isBusy(): boolean {
    return this.busyOp !== null;
  }

  /** 当前主密钥的编号；锁定时是文件头里的。 */
  keyId(): string | null {
    if (this.current) return keyIdOf(this.current);
    return this.header?.keyId ?? null;
  }

  /** 解锁（口令或重置）时通知。返回取消订阅的函数。 */
  subscribe(fn: (e: VaultEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  setArgon2Supported(ok: boolean): void {
    this.argon2SupportedValue = ok;
  }

  setNotice(text: string | null): void {
    this.noticeValue = text;
  }

  /** 错误次数和还要等多久（9.10）。 */
  attempts(): { failedAttempts: number; retryAfterMs: number } {
    return { failedAttempts: this.failures, retryAfterMs: this.retryAfterMs() };
  }

  // ---------- 读、加密、脱敏（SecretVault） ----------

  encrypt(plaintext: string): { ciphertext: string; nonce: string } {
    const key = this.requireKey();
    if (this.busyOp) throw new VaultBusyError();
    return encryptValue(key, plaintext, this.randomBytes, this.cipher);
  }

  decrypt(ciphertext: string, nonce: string): string {
    return this.decryptWithKeys(ciphertext, nonce);
  }

  /** 解密一个已保存的密钥；没有返回 null；主密钥不对时抛错；锁定时抛 VaultLockedError。 */
  reveal(name: string): string | null {
    // 私聊专用凭据只由主控连接器读取，禁止作为模型或执行器密钥引用。
    if (/^od-private-bot\.(telegram|qq)\.[a-f0-9]{32}$/.test(name)) return null;
    this.requireKey();
    const r = this.db.get<{ ciphertext: Uint8Array; nonce: Uint8Array }>("SELECT ciphertext, nonce FROM secrets WHERE secret_id = ?", name);
    if (!r) return null;
    try {
      return this.decryptWithKeys(r.ciphertext, r.nonce);
    } catch (err) {
      throw new Error(`密钥 ${name} 解密失败（主密钥不对或数据损坏）：${(err as Error).message}`);
    }
  }

  values(): SecretValue[] {
    if (!this.current && !this.cache) return EMPTY_VALUES as SecretValue[];
    return this.load().values;
  }

  /** 给命令总线用的脱敏函数。锁定时抛 VaultLockedError（9.9 的兜底）。 */
  redact(body: EventBody): EventBody {
    if (!this.current) throw new VaultLockedError("已锁定：密钥库没解锁，不能提交命令");
    return this.load().redactor.event(body);
  }

  /** 给日志、另存成文件的完整输出、汇报全文用的脱敏函数（D-134 第 4 点）。锁定时只换平台令牌。 */
  redactText(text: string): string {
    if (!this.current && !this.cache) return LOCKED_REDACTOR.text(text);
    return this.load().redactor.text(text);
  }

  /** 同进程重启时交给新服务的主密钥（m5-spec 10.3 第 8 步）：复制一份，归新服务管。锁定时为 null。 */
  handoverKey(): Buffer | null {
    if (!this.current) return null;
    const copy = Buffer.alloc(this.current.length);
    this.current.copy(copy);
    return copy;
  }

  /** 丢掉缓存，下次重新读表。 */
  refresh(): void {
    this.cache = null;
  }

  /**
   * 关闭之前（app 的 quiesce()；stop() 也先经过它）：不再开始新的解锁、切换、重置，之后来的抛 maintenance（503）。
   * 正在算 Argon2 的不等：它还没写任何文件，算完发现在关闭就放弃、把手上的密钥清零；
   * 已经开始写 .next、提交命令、改名的那一段等它做完（9.7 第 1～6 步不在中间断开），之后才关库、清零（9.5）。
   */
  async settle(): Promise<void> {
    this.closing = true;
    while (this.committing) await this.committing.catch(() => {});
  }

  /**
   * 关闭：取消订阅，主密钥清零（9.5）。缓存的脱敏表留着：关闭后的日志照样脱敏（值本来就是字符串，清不掉）。
   * 正常关闭前先 settle()；模拟崩溃时直接关：还没做完的切换在下一次 await 之后发现已关闭，不再动主密钥文件。
   */
  close(): void {
    this.closing = true;
    this.closed = true;
    this.unsubscribe?.();
    this.current?.fill(0);
    this.fallback?.fill(0);
    this.current = null;
    this.fallback = null;
  }

  // ---------- 解锁（9.10） ----------

  /** 用口令解锁。口令错抛 WrongPassphraseError（403），还要等、正在算抛 RetryLaterError、VaultBusyError（429）。 */
  async unlock(passphrase: string): Promise<{ failedAttempts: number }> {
    this.ensureOpen();
    if (this.current) throw new VaultStateError("conflict", "密钥库已经解锁");
    const header = this.header;
    if (!header) throw new VaultStateError("invalid_state", "默认模式没有口令");
    const { dek, failedBefore } = await this.verifyPassphrase(passphrase, header);
    // 算 Argon2 期间关闭了（stop、quiesce）：解开的主密钥清零，不装进已经关闭的密钥库（审查 E1-MEM-1）
    if (this.closing) {
      dek.fill(0);
      this.ensureOpen();
    }
    if (this.current) {
      // 核对口令期间被重置了（不该出现：重置也要等这把锁）
      dek.fill(0);
      throw new VaultStateError("conflict", "密钥库已经解锁");
    }
    this.current = dek;
    this.cache = null;
    this.emit({ type: "unlocked", failedAttempts: failedBefore, via: "passphrase" });
    return { failedAttempts: failedBefore };
  }

  // ---------- 切换（9.7），都要已经解锁 ----------

  /** 默认 → 口令：目标为口令模式的轮换。 */
  /** 仅用于本机已配对会话核验具体的私聊挑战，不导出密钥、不改变密钥库状态。 */
  async verifyBotOwner(passphrase: string): Promise<void> {
    if (this.modeValue !== "passphrase") throw new VaultStateError("conflict", "请先在主控设置密钥库口令");
    await this.exclusive("verify_bot_owner", () => this.checkCurrentPassphrase(passphrase));
  }

  async enablePassphrase(passphrase: string): Promise<{ keyId: string; secrets: number }> {
    this.requireKey();
    if (this.modeValue !== "default") throw new VaultStateError("conflict", "已经是口令模式");
    const problem = passphraseProblem(passphrase);
    if (problem) throw new VaultStateError("bad_request", problem);
    return this.exclusive("enable_passphrase", () => this.rotateTo({ mode: "passphrase", passphrase }));
  }

  /** 轮换主密钥。口令模式下要输现在的口令（新主密钥用同一个口令包装）。 */
  async rotate(current?: string): Promise<{ keyId: string; secrets: number }> {
    this.requireKey();
    if (this.modeValue === "passphrase") {
      if (typeof current !== "string") throw new VaultStateError("bad_request", "口令模式下轮换要输入现在的口令");
      return this.exclusive("rotate", async () => {
        await this.checkCurrentPassphrase(current);
        return this.rotateTo({ mode: "passphrase", passphrase: current });
      });
    }
    return this.exclusive("rotate", () => this.rotateTo({ mode: "default" }));
  }

  /** 改口令：用现在的口令解开文件里的 DEK，核对和内存里的一样，换新的盐、用新口令重新包装。不换 DEK，不动密文。 */
  async changePassphrase(current: string, next: string): Promise<{ keyId: string }> {
    this.requireKey();
    if (this.modeValue !== "passphrase") throw new VaultStateError("conflict", "不是口令模式");
    const problem = passphraseProblem(next);
    if (problem) throw new VaultStateError("bad_request", problem);
    return this.exclusive("change_passphrase", async () => {
      await this.checkCurrentPassphrase(current);
      this.ensureOpen();
      // 用副本包装：算 Argon2 期间关闭了（close() 把 this.current 清零），副本不受影响；算完发现在关闭就不写（审查 E1-KF-1）
      const key = this.copyKey();
      try {
        const header = await this.withArgon(() => wrapKey(key, next, this.kdfParams, this.wrapDeps()));
        this.ensureOpen();
        this.assertWrapped(key, header);
        return await this.commitStage(async () => {
          writeNextFile(this.keyFile, serializeHeader(header));
          await this.replaceOrRemember();
          this.abortIfClosed();
          this.header = header;
          await this.submitRecord({ keyId: header.keyId, mode: "passphrase", reason: "change_passphrase" });
          return { keyId: header.keyId };
        });
      } finally {
        key.fill(0);
      }
    });
  }

  /** 口令 → 默认：核对口令后把 DEK 原样写进 .next，改名替换。不轮换。 */
  async disablePassphrase(current: string): Promise<{ keyId: string }> {
    this.requireKey();
    if (this.modeValue !== "passphrase") throw new VaultStateError("conflict", "不是口令模式");
    return this.exclusive("disable_passphrase", async () => {
      await this.checkCurrentPassphrase(current);
      this.ensureOpen();
      return this.commitStage(async () => {
        const key = this.copyKey();
        let keyId: string;
        try {
          keyId = keyIdOf(key);
          // 写之前再核对一次：写进去的就是口令文件头里那把（全零的、被换过的不写）
          if (keyId !== this.header?.keyId) throw new VaultStateError("internal", "内存里的主密钥和主密钥文件的编号对不上，没有写主密钥文件");
          writeNextFile(this.keyFile, key);
        } finally {
          key.fill(0);
        }
        await this.replaceOrRemember();
        this.abortIfClosed();
        this.modeValue = "default";
        this.header = null;
        await this.submitRecord({ keyId, mode: "default", reason: "disable_passphrase" });
        return { keyId };
      });
    });
  }

  // ---------- 忘了口令（9.11），只在锁定时 ----------

  /** 放弃已保存的密钥，用新的主密钥重新开始。confirmText 要是"放弃 N 个密钥"。 */
  async reset(input: { confirmText: string; mode: VaultMode; passphrase?: string | undefined }): Promise<{ keyId: string; deleted: string[] }> {
    this.ensureOpen();
    if (this.current) throw new VaultStateError("conflict", "只能在锁定时重置；已经解锁了");
    if (this.busyOp || this.argonRunning) throw new VaultBusyError("正在核对口令或切换，稍后再试", "busy", { retryAfterMs: 1000 });
    const names = this.secretNames();
    const expected = `放弃 ${names.length} 个密钥`;
    if (typeof input.confirmText !== "string" || input.confirmText.trim() !== expected) throw new VaultStateError("bad_request", `确认文字要写"${expected}"`);
    if (input.mode === "passphrase") {
      const problem = passphraseProblem(input.passphrase ?? "");
      if (problem) throw new VaultStateError("bad_request", problem);
    }
    if (!this.sink) throw new VaultStateError("internal", "密钥库没接命令总线，不能重置");
    const sink = this.sink;
    return this.exclusiveLocked("reset", async () => {
      const dek2 = freshMasterKey(this.randomBytes);
      let header2: PassphraseHeader | null = null;
      try {
        // 口令模式先算 Argon2：这时还没写任何文件，算完发现在关闭就放弃，DEK2 清零（审查 E1-MEM-1）
        if (input.mode === "passphrase") header2 = await this.withArgon(() => wrapKey(dek2, input.passphrase!, this.kdfParams, this.wrapDeps()));
        this.ensureOpen();
        if (header2) this.assertWrapped(dek2, header2);
      } catch (e) {
        dek2.fill(0);
        throw e;
      }
      return this.commitStage(() => this.resetWith(input.mode, dek2, header2, names, sink));
    });
  }

  /** 重置写文件以后的部分：写 .next，切到 DEK2，提交 vault.reset，改名，通知解锁。 */
  private async resetWith(
    mode: VaultMode,
    dek2: Buffer,
    header2: PassphraseHeader | null,
    names: string[],
    sink: CommandSink,
  ): Promise<{ keyId: string; deleted: string[] }> {
    const keyId2 = keyIdOf(dek2);
    try {
      writeNextFile(this.keyFile, header2 ? serializeHeader(header2) : dek2);
    } catch (e) {
      dek2.fill(0);
      throw e;
    }
    // 先切到"用 DEK2 解锁、没有任何密钥值"的状态，再提交（入库前的脱敏要能用）
    this.current = dek2;
    this.resetting = true;
    this.cache = null;
    let committed = false;
    try {
      const out = await this.submit("reset", { type: "vault.reset", payload: { keyId: keyId2, mode } }, sink);
      this.abortIfClosed();
      committed = out.status === "accepted" || this.dbKeyId() === keyId2;
      if (!committed) throw new VaultStateError("conflict", `重置被拒绝：${out.status === "rejected" ? out.message : ""}`);
    } catch (e) {
      if (this.closed) {
        // 已经 close()（模拟崩溃）：DEK2 清零，不再动文件，启动时按 9.8 收拾
        dek2.fill(0);
        this.current = null;
        this.resetting = false;
        throw e;
      }
      if (!committed && this.dbKeyId() !== keyId2) {
        this.current = null;
        dek2.fill(0);
        this.resetting = false;
        this.cache = null;
        removeNextFile(this.keyFile);
        throw e;
      }
    }
    this.modeValue = mode;
    this.header = header2;
    await this.replaceOrRemember();
    this.resetting = false;
    this.cache = null;
    // 改名期间关闭了：不再通知解锁（不然 app 会放开关口、接着启动）
    this.abortIfClosed();
    const failedBefore = this.failures;
    this.failures = 0;
    this.lastFailureMs = 0;
    this.emit({ type: "unlocked", failedAttempts: failedBefore, via: "reset" });
    return { keyId: keyId2, deleted: names };
  }

  // ---------- 网页上显示的（GET /api/vault） ----------

  info(): VaultInfo {
    const loaded = this.current ? this.load() : null;
    const h = this.header;
    return {
      mode: this.modeValue,
      state: this.status(),
      keyFile: this.keyFile,
      keyId: this.keyId(),
      kdf: h ? { alg: "argon2id", memoryKiB: h.kdf.memoryKiB, passes: h.kdf.passes, parallelism: h.kdf.parallelism } : null,
      failedAttempts: this.failures,
      retryAfterMs: this.retryAfterMs(),
      secretCount: this.secretNames().length,
      undecryptable: loaded ? [...loaded.undecryptable] : [],
      ...this.replacementNames(),
      argon2Supported: this.argon2SupportedValue,
      renamePending: this.renamePendingValue,
      lastUnlockFailedAttempts: this.lastUnlockFailedAttempts(),
      notice: this.noticeValue,
    };
  }

  /** 用现在的主密钥解不开的密钥名（锁定时为空）。 */
  undecryptableNames(): string[] {
    return this.current ? [...this.load().undecryptable] : [];
  }

  /**
   * 切到口令模式之前就有的密钥（9.7"旧密文不清"）：最近一次 enable_passphrase 之前就写过的。之后没经 secret.put 更新过的
   * 列为还没换（notReplaced），更新过的列为已换（replaced，网页标"已换"）。轮换、重置的 secret.updated（命令编号以
   * cmd:vault: 开头）不算更新。不在口令模式时两样都是空的。
   */
  replacementNames(): { notReplaced: string[]; replaced: string[] } {
    const sw = this.db.get<{ sequence: number }>(
      "SELECT sequence FROM events WHERE event_type = 'vault.updated' AND json_extract(payload_json, '$.reason') = 'enable_passphrase' ORDER BY sequence DESC LIMIT 1",
    );
    const notReplaced: string[] = [];
    const replaced: string[] = [];
    if (!sw || this.modeValue !== "passphrase") return { notReplaced, replaced };
    for (const name of this.secretNames()) {
      const last = this.db.get<{ sequence: number }>(
        "SELECT sequence FROM events WHERE event_type = 'secret.updated' AND json_extract(payload_json, '$.name') = ? AND (command_id IS NULL OR command_id NOT LIKE 'cmd:vault:%') ORDER BY sequence DESC LIMIT 1",
        name,
      );
      if (!last || last.sequence < sw.sequence) {
        notReplaced.push(name);
        continue;
      }
      // 更新过：切换之前就有的才算"已换"，切换以后新加的不列
      const first = this.db.get<{ sequence: number }>(
        "SELECT sequence FROM events WHERE event_type = 'secret.updated' AND json_extract(payload_json, '$.name') = ? ORDER BY sequence ASC LIMIT 1",
        name,
      );
      if (first && first.sequence < sw.sequence) replaced.push(name);
    }
    return { notReplaced, replaced };
  }

  /** 切到口令模式之前就有、之后没更新过的密钥（见 replacementNames）。 */
  notReplacedNames(): string[] {
    return this.replacementNames().notReplaced;
  }

  // ---------- 内部 ----------

  private requireKey(): Buffer {
    if (!this.current) throw new VaultLockedError();
    return this.current;
  }

  private emit(e: VaultEvent): void {
    for (const l of Array.from(this.listeners)) {
      try {
        l(e);
      } catch (err) {
        this.logger?.warn("密钥库的监听器出错", err);
      }
    }
  }

  private wrapDeps() {
    return { argon2: this.argon2, cipher: this.cipher, ...(this.randomBytes ? { randomBytes: this.randomBytes } : {}) };
  }

  private retryAfterMs(): number {
    if (this.failures < FREE_ATTEMPTS) return 0;
    const wait = Math.min(2 ** (this.failures - FREE_ATTEMPTS) * 1000, MAX_WAIT_MS);
    return Math.max(0, this.lastFailureMs + wait - this.nowMs());
  }

  /** 同一时刻只算一次 Argon2（每次 64 MiB 内存，9.10）。 */
  private async withArgon<T>(fn: () => Promise<T>): Promise<T> {
    if (this.argonRunning) throw new VaultBusyError("正在核对口令，稍后再试", "busy", { retryAfterMs: 1000, failedAttempts: this.failures });
    this.argonRunning = true;
    try {
      return await fn();
    } finally {
      this.argonRunning = false;
    }
  }

  /** 核对口令（解锁和切换共用错误计数和那把锁，9.7 最后一段、9.10）。成功返回解开的 DEK（调用方负责清零）。 */
  private async verifyPassphrase(passphrase: string, header: PassphraseHeader): Promise<{ dek: Buffer; failedBefore: number }> {
    if (typeof passphrase !== "string" || passphrase.length === 0) throw new VaultStateError("bad_request", "要输入口令");
    if (Buffer.byteLength(passphrase, "utf8") > MAX_PASSPHRASE_INPUT_BYTES) throw new VaultStateError("bad_request", "口令太长");
    const wait = this.retryAfterMs();
    if (wait > 0) throw new RetryLaterError(wait, this.failures);
    return this.withArgon(async () => {
      const dek = await unwrapKey(header, passphrase, { ...this.wrapDeps(), limits: this.kdfLimits, path: this.keyFile });
      if (!dek) {
        this.failures += 1;
        this.lastFailureMs = this.nowMs();
        if (this.failures === UNLOCK_FAILURE_ALERT) {
          this.logger?.warn(`口令已经连续错了 ${UNLOCK_FAILURE_ALERT} 次`, { failedAttempts: this.failures });
          // 已解锁时（改口令、切回默认、轮换验现在的口令）能直接提交命令：马上发通知（9.7 最后一段、9.10，审查 E1-UNLOCK-NOTICE-1）。
          // 锁定时提交不了，解锁以后随 vault.unlocked 发。
          if (this.current && !this.closing) await this.alertFailures(this.failures);
        }
        throw new WrongPassphraseError({ failedAttempts: this.failures, retryAfterMs: this.retryAfterMs() });
      }
      const failedBefore = this.failures;
      this.failures = 0;
      this.lastFailureMs = 0;
      return { dek, failedBefore };
    });
  }

  /** 切换前核对现在的口令（只有网页会话不够，9.7）：解开的 DEK 要和内存里的一样。 */
  private async checkCurrentPassphrase(passphrase: string): Promise<void> {
    const header = this.header;
    if (!header) throw new VaultStateError("invalid_state", "默认模式没有口令");
    const { dek } = await this.verifyPassphrase(passphrase, header);
    try {
      this.ensureOpen();
      if (!this.current || !dek.equals(this.current)) throw new VaultStateError("conflict", "主密钥文件里的主密钥和内存里的不一样（文件被换过？），没有切换");
    } finally {
      dek.fill(0);
    }
  }

  /** 关闭途中（settle()、close() 之后）不再往下做：开始之前和每次 await 之后查。调用方负责把手上的密钥清零。 */
  private ensureOpen(): void {
    if (this.closing) throw new VaultStateError("maintenance", "OpenDots 正在关闭，密钥库没有接着做");
  }

  /** 写文件那一段里每次 await 之后查：已经 close() 了（只有模拟崩溃会走到这里）就不再动主密钥文件和内存里的状态。 */
  private abortIfClosed(): void {
    if (this.closed) throw new VaultStateError("maintenance", "密钥库已经关闭，没有接着做");
  }

  /** 当前主密钥的副本（算 Argon2 期间 close() 清零的是 this.current，不影响副本）。调用方用完清零。 */
  private copyKey(): Buffer {
    const key = this.requireKey();
    const copy = Buffer.alloc(key.length);
    key.copy(copy);
    return copy;
  }

  /** 写 .next 之前再核对一次：包进去的确实是这把主密钥（全零的、被换过的对不上，不写）。 */
  private assertWrapped(dek: Buffer, header: PassphraseHeader): void {
    if (dek.length !== 32 || keyIdOf(dek) !== header.keyId) throw new VaultStateError("internal", "包装出来的主密钥编号对不上，没有写主密钥文件");
  }

  /**
   * 写 .next、提交命令、改名的那一段（9.7 第 1～6 步里不能中途放弃的部分）：开始之前查一次是否在关闭，
   * 开始以后 settle() 等它做完。busy 保证同一时刻最多一段。
   */
  private async commitStage<T>(fn: () => Promise<T>): Promise<T> {
    this.ensureOpen();
    const p = fn();
    this.committing = p;
    try {
      return await p;
    } finally {
      if (this.committing === p) this.committing = null;
    }
  }

  /** 已解锁时同一时刻只做一件切换（busy）。还有没换成的主密钥文件、库里还没记 keyId、有解不开的密钥时不切换。 */
  private async exclusive<T>(op: string, fn: () => Promise<T>): Promise<T> {
    this.ensureOpen();
    if (this.busyOp) throw new VaultBusyError(`密钥库正在${this.busyOp === op ? "做这件事" : "切换"}，稍后再试`);
    if (this.renamePendingValue) throw new VaultStateError("conflict", "上次切换后主密钥文件没换成，重启 OpenDots 之后再切换");
    if (this.dbKeyId() === null) throw new VaultStateError("invalid_state", "库里还没记下主密钥编号（有解不开的密钥？先删掉或重新录入），不能切换");
    const bad = this.undecryptableNames();
    if (bad.length > 0) throw new VaultStateError("invalid_state", `有 ${bad.length} 个密钥用现在的主密钥解不开，先删掉或重新录入：${bad.join("、")}`, { names: bad });
    this.busyOp = op;
    try {
      return await fn();
    } finally {
      this.busyOp = null;
    }
  }

  private async exclusiveLocked<T>(op: string, fn: () => Promise<T>): Promise<T> {
    this.busyOp = op;
    try {
      return await fn();
    } finally {
      this.busyOp = null;
    }
  }

  /** 第 5 步：改名替换。一直不成功：内存里已经是新的，照常运行，提醒重启时再试（9.7）。 */
  private async replaceOrRemember(): Promise<void> {
    try {
      await replaceWithNext(this.keyFile, this.replaceDeps);
      this.renamePendingValue = false;
    } catch (e) {
      this.renamePendingValue = true;
      this.logger?.warn("主密钥文件没换成，重启时会再试", { file: this.keyFile, error: String(e) });
    }
  }

  /** 轮换（9.7 第 1～6 步）。调用方已经核对过口令、拿到了 busy。 */
  private async rotateTo(target: { mode: VaultMode; passphrase?: string }): Promise<{ keyId: string; secrets: number }> {
    const sink = this.sink;
    if (!sink) throw new VaultStateError("internal", "密钥库没接命令总线，不能轮换");
    for (let attempt = 1; ; attempt++) {
      const dek2 = freshMasterKey(this.randomBytes);
      let header2: PassphraseHeader | null = null;
      try {
        // 1a. 口令模式先算 Argon2 包装 DEK2：这时还没写任何文件，算完发现在关闭就放弃（审查 E1-KF-1）
        if (target.mode === "passphrase") header2 = await this.withArgon(() => wrapKey(dek2, target.passphrase!, this.kdfParams, this.wrapDeps()));
        this.ensureOpen();
        if (header2) this.assertWrapped(dek2, header2);
      } catch (e) {
        dek2.fill(0);
        throw e;
      }
      const done = await this.commitStage(() => this.rekeyOnce(target.mode, dek2, header2, sink, attempt < REKEY_ATTEMPTS));
      if (done) return done;
    }
  }

  /**
   * 轮换写文件以后的部分（9.7 第 1～6 步）：DEK1 在这里才取（前面算 Argon2 时可能已经关闭）。
   * 决策函数说密钥名的集合中途变了、还能再试时回滚并返回 null。
   */
  private async rekeyOnce(
    mode: VaultMode,
    dek2: Buffer,
    header2: PassphraseHeader | null,
    sink: CommandSink,
    canRetry: boolean,
  ): Promise<{ keyId: string; secrets: number } | null> {
    const keyId2 = keyIdOf(dek2);
    let dek1: Buffer;
    try {
      dek1 = this.requireKey();
    } catch (e) {
      dek2.fill(0);
      throw e;
    }
    let wroteNext = false;
    let swapped = false;
    let committed = false;
    try {
      // 1b. 新主密钥文件的内容独占写到 .next
      writeNextFile(this.keyFile, header2 ? serializeHeader(header2) : dek2);
      wroteNext = true;
      // 2. 用旧的 DEK1 解开所有密钥。有解不开的就停
      const rows = this.db.all<{ secret_id: string; ciphertext: Uint8Array; nonce: Uint8Array }>("SELECT secret_id, ciphertext, nonce FROM secrets ORDER BY secret_id");
      const bad: string[] = [];
      const secrets: { name: string; ciphertext: string; nonce: string }[] = [];
      for (const r of rows) {
        let value: string;
        try {
          value = decryptValue(dek1, r.ciphertext, r.nonce, this.cipher);
        } catch {
          bad.push(r.secret_id);
          continue;
        }
        // 3. 用 DEK2 重新加密
        secrets.push({ name: r.secret_id, ...encryptValue(dek2, value, this.randomBytes, this.cipher) });
      }
      if (bad.length > 0) throw new VaultStateError("invalid_state", `有 ${bad.length} 个密钥用现在的主密钥解不开，没有轮换：${bad.join("、")}`, { names: bad });
      // 4. DEK2 成为当前主密钥，DEK1 留作后备（换密钥和提交之间正好有请求在读密钥）
      this.current = dek2;
      this.fallback = dek1;
      this.cache = null;
      swapped = true;
      let out: Awaited<ReturnType<CommandSink["submit"]>> | null = null;
      try {
        out = await this.submit("rekey", { type: "vault.rekey", payload: { keyId: keyId2, mode, secrets } }, sink);
      } catch (e) {
        // 提交途中出错：以库里记的为准（已经关闭的库读不了，按没提交算）
        if (this.closed || this.dbKeyId() !== keyId2) throw e;
      }
      this.abortIfClosed();
      committed = out?.status === "accepted" || this.dbKeyId() === keyId2;
      if (!committed) {
        const rejected = out && out.status === "rejected" ? out : null;
        if (rejected?.code === "conflict" && canRetry) {
          this.rollback(dek1, dek2, wroteNext);
          swapped = false;
          return null;
        }
        throw new VaultStateError(rejected?.code === "conflict" ? "conflict" : "internal", `轮换被拒绝：${rejected?.message ?? "原因不明"}`);
      }
      this.modeValue = mode;
      this.header = header2;
      // 5. 改名替换
      await this.replaceOrRemember();
      // 6. DEK1 清零
      this.fallback = null;
      dek1.fill(0);
      this.cache = null;
      this.logger?.info?.("主密钥已轮换", { keyId: keyId2, mode, secrets: secrets.length });
      return { keyId: keyId2, secrets: secrets.length };
    } catch (e) {
      if (!committed) {
        if (swapped) this.rollback(dek1, dek2, wroteNext);
        else {
          dek2.fill(0);
          // 只删自己写的（写之前就在的 .next 是上次没收尾的切换留下的，归启动时的恢复管）
          if (wroteNext && !this.closed) removeNextFile(this.keyFile);
        }
      }
      throw e;
    }
  }

  /** 轮换没提交：换回 DEK1，DEK2 清零，删掉自己写的 .next。已经关闭了（模拟崩溃）：两把都清零，不换回、不动文件（启动时按 9.8 收拾）。 */
  private rollback(dek1: Buffer, dek2: Buffer, wroteNext: boolean): void {
    dek2.fill(0);
    this.fallback = null;
    this.cache = null;
    if (this.closed) {
      dek1.fill(0);
      this.current = null;
      return;
    }
    this.current = dek1;
    if (wroteNext) removeNextFile(this.keyFile);
  }

  /** 已解锁时验口令连错满 5 次：提交 vault.passphrase_failures 发系统通知。提交失败只记警告，不盖掉"口令不对"。 */
  private async alertFailures(failedAttempts: number): Promise<void> {
    if (!this.sink) return;
    try {
      const out = await this.submit("failures", { type: "vault.passphrase_failures", payload: { failedAttempts } }, this.sink);
      if (out.status === "rejected") this.logger?.warn("口令连错的通知被拒绝", { message: out.message });
    } catch (e) {
      this.logger?.warn("口令连错的通知没发出去", { error: String(e) });
    }
  }

  private async submitRecord(payload: { keyId: string | null; mode: VaultMode; reason: string }): Promise<void> {
    if (!this.sink) return;
    const out = await this.submit("record", { type: "vault.record", payload }, this.sink);
    if (out.status === "rejected") this.logger?.warn("记下密钥库的状态被拒绝", { reason: payload.reason, message: out.message });
  }

  private submit(kind: string, body: CommandBodyInput, sink: CommandSink): ReturnType<CommandSink["submit"]> {
    const cmd = { commandId: `cmd:vault:${kind}:${randomUUID()}`, actor: "runtime", issuedAt: this.nowIso(), body } as Command;
    return sink.submit(cmd);
  }

  private dbState(): VaultState | null {
    const r = this.db.get<{ value_json: string }>("SELECT value_json FROM platform_state WHERE key = 'vault'");
    return r ? (JSON.parse(r.value_json) as VaultState) : null;
  }

  private dbKeyId(): string | null {
    return this.dbState()?.keyId ?? null;
  }

  private lastUnlockFailedAttempts(): number | null {
    const r = this.db.get<{ n: number }>("SELECT json_extract(payload_json, '$.failedAttempts') AS n FROM events WHERE event_type = 'vault.unlocked' ORDER BY sequence DESC LIMIT 1");
    return r ? Number(r.n) : null;
  }

  private secretNames(): string[] {
    return this.db.all<{ secret_id: string }>("SELECT secret_id FROM secrets ORDER BY secret_id").map((r) => r.secret_id);
  }

  private decryptWithKeys(ciphertext: Uint8Array | string, nonce: Uint8Array | string): string {
    const key = this.requireKey();
    try {
      return decryptValue(key, ciphertext, nonce, this.cipher);
    } catch (e) {
      if (!this.fallback) throw e;
      return decryptValue(this.fallback, ciphertext, nonce, this.cipher);
    }
  }

  private load(): Loaded {
    if (this.cache) return this.cache;
    // 读表时记日志会再调脱敏（logger → redactText → load）：正在读的这一轮按"没有值"处理
    if (this.loading || !this.current) return { values: EMPTY_VALUES as SecretValue[], redactor: LOCKED_REDACTOR, undecryptable: [] };
    this.loading = true;
    const failed: { name: string; error: unknown }[] = [];
    let loaded: Loaded;
    try {
      const values: SecretValue[] = [];
      for (const r of this.db.all<{ secret_id: string; ciphertext: Uint8Array; nonce: Uint8Array }>("SELECT secret_id, ciphertext, nonce FROM secrets ORDER BY secret_id")) {
        try {
          values.push({ name: r.secret_id, value: this.decryptWithKeys(r.ciphertext, r.nonce) });
        } catch (err) {
          failed.push({ name: r.secret_id, error: err });
        }
      }
      loaded = { values, redactor: createRedactor(values), undecryptable: failed.map((f) => f.name) };
      if (this.unsubscribe) this.cache = loaded;
    } finally {
      this.loading = false;
    }
    if (!this.resetting) for (const f of failed) this.logger?.warn(`密钥 ${f.name} 解密失败，脱敏时跳过`, f.error);
    return loaded;
  }
}
