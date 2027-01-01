// SPDX-License-Identifier: GPL-3.0-or-later
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readCodexAccount, type CostSourceTimers } from "./cost-source.ts";
import type { JsonRpcConnection } from "./jsonrpc.ts";

/** 每个本机驱动一份。仅在内存中比较带随机密钥的主体摘要，对外只给无关的随机 UUID。
 * 重启、登出、换号或读不到主体后重登，都不能复用以前的授权。 */
export class LoginGeneration {
  readonly #key = randomBytes(32);
  #current: { signature: string; generation: string } | undefined;

  clear(): void {
    this.#current = undefined;
  }

  async observe(conn: Pick<JsonRpcConnection, "request">, opts: { timers: CostSourceTimers; timeoutMs?: number; beforeTurn?: boolean }): Promise<string | undefined> {
    const response = await readCodexAccount(conn, opts);
    if (response?.account?.type !== "chatgpt" || typeof response.userId !== "string" || !response.userId.trim()) {
      this.clear();
      return undefined;
    }
    const signature = createHmac("sha256", this.#key).update(response.userId).digest("hex");
    if (!this.#current || signature !== this.#current.signature) this.#current = { signature, generation: randomUUID() };
    return this.#current.generation;
  }
}
