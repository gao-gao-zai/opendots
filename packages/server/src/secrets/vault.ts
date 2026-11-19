// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库（D-134）：主密钥文件 + secrets 表里的密文。解密后的值缓存在内存里给脱敏用，
// 订阅了事件流时，收到 secret.updated 就让缓存失效；没订阅时每次都重新读表。
import type { EventBody, StoredEvent } from "@opendots/contracts";
import type { Db } from "../db/database.ts";
import type { EventFeed, SecretVault } from "../types.ts";
import { decryptValue, encryptValue, loadOrCreateMasterKey, type RandomBytes } from "./crypto.ts";
import { createRedactor, type Redactor, type SecretValue } from "./redact.ts";

export interface FileSecretVaultOptions {
  /** 主密钥文件（Paths.masterKeyFile），没有就创建。 */
  keyFile: string;
  db: Db;
  /** 订阅它来让缓存失效。 */
  feed?: EventFeed;
  randomBytes?: RandomBytes;
  logger?: { warn(message: string, data?: unknown): void };
}

export class FileSecretVault implements SecretVault {
  private readonly key: Buffer;
  private readonly db: Db;
  private readonly randomBytes: RandomBytes | undefined;
  private readonly logger: FileSecretVaultOptions["logger"];
  private readonly unsubscribe: (() => void) | null;
  private cache: { values: SecretValue[]; redactor: Redactor } | null = null;

  constructor(opts: FileSecretVaultOptions) {
    this.key = loadOrCreateMasterKey(opts.keyFile, opts.randomBytes);
    this.db = opts.db;
    this.randomBytes = opts.randomBytes;
    this.logger = opts.logger;
    this.unsubscribe = opts.feed
      ? opts.feed.subscribe((e: StoredEvent) => {
          if (e.body.type === "secret.updated") this.cache = null;
        })
      : null;
  }

  encrypt(plaintext: string): { ciphertext: string; nonce: string } {
    return encryptValue(this.key, plaintext, this.randomBytes);
  }

  decrypt(ciphertext: string, nonce: string): string {
    return decryptValue(this.key, ciphertext, nonce);
  }

  /** 解密一个已保存的密钥；没有返回 null；主密钥不对时抛错。 */
  reveal(name: string): string | null {
    const r = this.db.get<{ ciphertext: Uint8Array; nonce: Uint8Array }>(
      "SELECT ciphertext, nonce FROM secrets WHERE secret_id = ?",
      name,
    );
    if (!r) return null;
    try {
      return decryptValue(this.key, r.ciphertext, r.nonce);
    } catch (err) {
      throw new Error(`密钥 ${name} 解密失败（主密钥不对或数据损坏）：${(err as Error).message}`);
    }
  }

  values(): SecretValue[] {
    return this.load().values;
  }

  /** 给命令总线用的脱敏函数。 */
  redact(body: EventBody): EventBody {
    return this.load().redactor.event(body);
  }

  /** 给另存成文件的完整输出、汇报全文用的脱敏函数（D-134 第 4 点）。 */
  redactText(text: string): string {
    return this.load().redactor.text(text);
  }

  /** 同进程重启时交给新服务的主密钥（m5-spec 10.3 第 8 步）：复制一份，归新服务管。 */
  handoverKey(): Buffer | null {
    const copy = Buffer.alloc(this.key.length);
    this.key.copy(copy);
    return copy;
  }

  /** 丢掉缓存，下次重新读表。 */
  refresh(): void {
    this.cache = null;
  }

  close(): void {
    this.unsubscribe?.();
  }

  private load(): { values: SecretValue[]; redactor: Redactor } {
    if (this.cache) return this.cache;
    const values: SecretValue[] = [];
    for (const r of this.db.all<{ secret_id: string; ciphertext: Uint8Array; nonce: Uint8Array }>(
      "SELECT secret_id, ciphertext, nonce FROM secrets ORDER BY secret_id",
    )) {
      try {
        values.push({ name: r.secret_id, value: decryptValue(this.key, r.ciphertext, r.nonce) });
      } catch (err) {
        this.logger?.warn(`密钥 ${r.secret_id} 解密失败，脱敏时跳过`, err);
      }
    }
    const loaded = { values, redactor: createRedactor(values) };
    if (this.unsubscribe) this.cache = loaded;
    return loaded;
  }
}
