// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import { defaultCipher, NONCE_BYTES } from "../secrets/crypto.ts";
import { sessionHashOf } from "./auth.ts";
import { HttpError } from "./errors.ts";

const boundedId = z.string().min(1).max(256);
export const dialogueScope = z.strictObject({
  sessionId: boundedId.nullable(), contextGeneration: z.int().positive(),
});
export const dialogueRequest = dialogueScope.extend({
  requestId: z.uuid(), modelRevision: z.string().regex(/^[0-9a-f]{64}$/),
  text: z.string().trim().min(1).max(1500), confirmModel: z.literal(true),
  reference: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("message"), sessionId: boundedId, ordinal: z.int().nonnegative() }),
    z.strictObject({ kind: z.literal("reply"), id: z.uuid() }),
    z.strictObject({ kind: z.literal("work_order"), id: boundedId, revision: z.int().positive() }),
  ]).optional(),
});
export type DialogueRequest = z.infer<typeof dialogueRequest>;
export type DialogueItem = Pick<DialogueRequest, "text" | "reference"> & {
  id: string; state: "queued" | "answering" | "answered" | "failed" | "cancelled";
  createdAt: number; updatedAt: number; answer?: string; error?: string;
};
type Row = { request_hash: string; expires_ms: number; nonce: Uint8Array; ciphertext: Uint8Array };
export const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const changed = () => new HttpError("conflict", "对话、问题、模型或引用已变化，请重新核对。");

/** Isolated from goal drafts. The session FK, expiry sweep and purge all apply to these rows too. */
export function dialogueLog(db: Db, clock: { nowMs(): number }, token: string, dotId: string, scope: z.infer<typeof dialogueScope>) {
  return encryptedLog<DialogueItem>(db, clock, token, dotId, scope, "dialogue", 60);
}

export function encryptedLog<T extends { id: string; createdAt: number }>(db: Db, clock: { nowMs(): number },
    token: string, dotId: string, scope: z.infer<typeof dialogueScope>, kind: "dialogue" | "plan", limit: number) {
  const owner = sessionHashOf(token);
  const prefix = kind + ":" + digest([owner, dotId, scope.sessionId, scope.contextGeneration]) + ":";
  const key = (id: string) => prefix + id;
  const crypt = (op: "encrypt" | "decrypt", row: Omit<Row, "ciphertext">, value: Uint8Array) => {
    const secret = Buffer.from(hkdfSync("sha256", token, row.nonce, "opendots/" + kind + "/v1", 32));
    const aad = Buffer.from(JSON.stringify([row.request_hash, owner, row.expires_ms]));
    try { return defaultCipher(secret, row.nonce, aad)[op](value); }
    finally { secret.fill(0); }
  };
  const read = (row: Row): T => {
    try { return JSON.parse(Buffer.from(crypt("decrypt", row, row.ciphertext)).toString("utf8")); }
    catch { throw changed(); }
  };
  return {
    key,
    // Replacing a named credential changes its nonce even at the same clock
    // tick. No plaintext or encrypted credential is needed for this check.
    credentialRevision(name: string | null | undefined) {
      return name ? db.get<{ revision: string }>(
        "SELECT hex(nonce) AS revision FROM secrets WHERE secret_id=?", name)?.revision ?? null : null;
    },
    list() {
      return db.all<Row>(`SELECT * FROM goal_receipts WHERE request_hash GLOB ? AND session_hash = ? AND expires_ms > ?
        ORDER BY rowid DESC LIMIT ?`, prefix + "*", owner, clock.nowMs(), limit).reverse().map(read);
    },
    get(id: string) {
      const row = db.get<Row>("SELECT * FROM goal_receipts WHERE request_hash=? AND session_hash=? AND expires_ms>?",
        key(id), owner, clock.nowMs());
      return row && read(row);
    },
    put(item: T, insert = false) {
      const row = { request_hash: key(item.id), expires_ms: item.createdAt + 86_400_000, nonce: randomBytes(NONCE_BYTES) };
      const data = crypt("encrypt", row, Buffer.from(JSON.stringify(item)));
      if (insert) {
        db.run("INSERT INTO goal_receipts(request_hash,session_hash,expires_ms,nonce,ciphertext) VALUES(?,?,?,?,?)",
          row.request_hash, owner, row.expires_ms, row.nonce, data);
      } else {
        // Never reinsert a row after purge or revocation. Updates cannot extend its lifetime.
        db.run("UPDATE goal_receipts SET nonce=?,ciphertext=? WHERE request_hash=? AND session_hash=? AND expires_ms>?",
          row.nonce, data, row.request_hash, owner, clock.nowMs());
      }
      return item;
    },
  };
}
export type DialogueLog = ReturnType<typeof dialogueLog>;
