// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { manageDrafts } from "./goal-drafts.ts";
import type { PlanRecord } from "./conversation-plans.ts";
import { dialogueLog, encryptedLog } from "./dialogue-log.ts";
import type { Db } from "../db/database.ts";
import { defaultCipher, NONCE_BYTES } from "../secrets/crypto.ts";
import { sessionHashOf } from "./auth.ts";
import { HttpError } from "./errors.ts";

const expired = () => new HttpError("conflict", "找不到仍有效的原回执，请核对任务与费用。未重复请求。");
type Row = { session_hash: string; expires_ms: number; nonce: Uint8Array; ciphertext: Uint8Array };

/** Recover a lost response only with the original random web cookie. Never persist the cookie,
 * request text, plaintext answer or derived key. A replay cannot extend the original deadline. */
export class GoalReceipts {
  private generation = 0;
  private readonly db: Db;
  private readonly clock: { nowMs(): number };

  constructor(db: Db, clock: { nowMs(): number }) {
    this.db = db;
    this.clock = clock;
    this.prune();
  }

  drafts(token: string, input: unknown, store: Parameters<typeof manageDrafts>[4]) {
    return manageDrafts(this.db, this.clock.nowMs(), token, input, store);
  }

  dialogue(token: string, dotId: string, scope: Parameters<typeof dialogueLog>[4], access?: Parameters<typeof dialogueLog>[5]) {
    return dialogueLog(this.db, this.clock, token, dotId, scope, access);
  }

  plans(token: string, dotId: string, scope: Parameters<typeof dialogueLog>[4], access?: Parameters<typeof dialogueLog>[5]) {
    return encryptedLog<PlanRecord>(this.db, this.clock, token, dotId, scope, "plan", 12, access);
  }

  hasPlanDecision(id: string) {
    return !!this.db.get("SELECT 1 FROM command_receipts WHERE command_id GLOB ? LIMIT 1", "cmd:plan:" + id + ":*");
  }

  prune() {
    this.db.run("DELETE FROM goal_receipts WHERE expires_ms <= ?", this.clock.nowMs());
  }

  invalidate() {
    this.generation++;
    this.db.run("DELETE FROM goal_receipts");
  }

  open(token: string | null, key: string, payload: unknown, only: boolean) {
    if (!token) throw expired();
    const generation = this.generation;
    const id = createHash("sha256").update(key).digest("hex");
    const session = sessionHashOf(token);
    const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const crypt = (nonce: Uint8Array, expires: number, mode: "encrypt" | "decrypt", data: Uint8Array) => {
      const secret = Buffer.from(hkdfSync("sha256", token, nonce, "opendots/goal-receipt/v1", 32));
      const aad = Buffer.from(JSON.stringify([id, session, fingerprint, expires]));
      try { return defaultCipher(secret, nonce, aad)[mode](data); }
      finally { secret.fill(0); }
    };
    const row = this.db.get<Row>("SELECT * FROM goal_receipts WHERE request_hash = ?", id);
    let result: string | undefined;
    const expiresAt = row?.expires_ms ?? this.clock.nowMs() + 180_000;
    if (row) {
      if (row.session_hash !== session || row.expires_ms <= this.clock.nowMs()) throw expired();
      try { result = Buffer.from(crypt(row.nonce, row.expires_ms, "decrypt", row.ciphertext)).toString("utf8"); }
      catch { throw expired(); }
    } else if (only) throw expired();
    return {
      valid: () => this.generation === generation && this.clock.nowMs() < expiresAt,
      result,
      save: (value: string) => {
        if (this.generation !== generation) throw expired();
        const expires = expiresAt;
        const nonce = randomBytes(NONCE_BYTES);
        const ciphertext = crypt(nonce, expires, "encrypt", Buffer.from(value));
        this.prune();
        this.db.run(`INSERT INTO goal_receipts(request_hash, session_hash, expires_ms, nonce, ciphertext)
          VALUES(?, ?, ?, ?, ?)`, id, session, expires, nonce, ciphertext);
      },
    };
  }
}
