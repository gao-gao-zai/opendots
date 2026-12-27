// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { GoalControl, GoalCreate, GoalScope } from "@opendots/contracts";
import { z } from "zod";
import type { Db } from "../db/database.ts";
import { defaultCipher, NONCE_BYTES } from "../secrets/crypto.ts";
import { sessionHashOf } from "./auth.ts";
import type { HttpAppDeps } from "./deps.ts";
import { badRequest, HttpError } from "./errors.ts";

const id = GoalControl.shape.goalId;
const questions = z.array(z.string().max(500)).max(8);
const fields = GoalCreate.shape.items.element.shape;
const version = z.string().regex(/^[a-f0-9]{64}$/);
const item = z.strictObject({
  scope: GoalScope.nullable(), dotId: z.string().max(256), title: z.string().max(160),
  description: z.string().max(12000), criteria: z.string().max(20100), duty: z.string().max(6000),
  questions: questions.optional(), dependsOn: z.array(z.int().nonnegative()).max(15),
  waitFor: z.array(id).max(16).optional(), steps: fields.steps, criterionRules: fields.criterionRules,
});
const snapshot = z.strictObject({
  goalId: id, revisions: GoalControl.shape.revisions, questions,
  // Keep only the reference for a registered item. Neither confirmations nor permissions survive.
  items: z.array(z.union([z.strictObject({ registered: id }), item])).min(2).max(16),
});
const action = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("save"), draft: snapshot, version: version.nullable() }),
  z.strictObject({ action: z.literal("read"), goalId: id, version }),
  z.strictObject({ action: z.literal("delete"), goalId: id, version }),
]);
type Row = { request_hash: string; expires_ms: number; nonce: Uint8Array; ciphertext: Uint8Array };
const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const conflict = () => new HttpError("conflict", "草稿、会话或任务已变化，请重新读取并核对。");

function check(store: HttpAppDeps["store"], draft: z.infer<typeof snapshot>) {
  const ids = draft.items.flatMap(x => "registered" in x ? [x.registered] : []);
  const orders = ids.map(key => store.get("workOrders", key));
  const root = orders[0]?.managed;
  if (!root?.coordination || !root.members || ids.length === draft.items.length ||
      new Set(ids).size !== ids.length || root.members.length !== ids.length ||
      root.members.some(key => !ids.includes(key)) || draft.revisions.length !== ids.length ||
      orders.some(o => !o?.managed || o.managed.goalId !== draft.goalId || o.managed.supersededBy ||
        JSON.stringify(o.managed.members) !== JSON.stringify(root.members) ||
        !draft.revisions.some(r => r.workOrderId === o.id && r.revision === o.managed!.revision))) throw conflict();
  if (draft.items.some((x, i) => !("registered" in x) &&
      (x.dependsOn.some(n => n >= i) || x.waitFor?.some(key => !ids.includes(key))))) {
    throw badRequest("请核对草稿前置项");
  }
  return root.goalTitle;
}

// The same expiry and purge lifecycle as proposal receipts, with a separate key domain.
// All reads, CAS checks and writes run synchronously on the owner connection.
export function manageDrafts(db: Db, now: number, token: string, input: unknown, store: HttpAppDeps["store"]) {
  const parsed = action.safeParse(input);
  if (!parsed.success || Buffer.byteLength(JSON.stringify(input)) > 256 * 1024) throw badRequest("请核对草稿内容或长度");
  const req = parsed.data;
  const session = sessionHashOf(token);
  const rows = db.all<Row>("SELECT * FROM goal_receipts WHERE session_hash = ? AND request_hash GLOB 'draft:*' AND expires_ms > ? ORDER BY expires_ms DESC LIMIT 13", session, now);
  const crypt = (mode: "encrypt" | "decrypt", key: string, expires: number, nonce: Uint8Array, value: Uint8Array) => {
    const secret = Buffer.from(hkdfSync("sha256", token, nonce, "opendots/pending/v1", 32));
    const aad = Buffer.from(JSON.stringify([key, session, expires]));
    try { return defaultCipher(secret, nonce, aad)[mode](value); }
    finally { secret.fill(0); }
  };
  const decode = (row: Row) => {
    const bytes = crypt("decrypt", row.request_hash, row.expires_ms, row.nonce, row.ciphertext);
    return snapshot.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
  };
  const descriptor = (row: Row, goalId: string) => ({
    goalId, version: hash(row.ciphertext), expires: new Date(row.expires_ms).toISOString(),
  });
  if (req.action === "list") {
    return { drafts: rows.flatMap(row => {
      try {
        const draft = decode(row);
        const first = draft.revisions[0]!;
        const m = store.get("workOrders", first.workOrderId)?.managed;
        return [{ ...descriptor(row, draft.goalId), title: m?.goalId === draft.goalId ? m.goalTitle : "待核对目标" }];
      } catch { return []; }
    }) };
  }
  const goalId = req.action === "save" ? req.draft.goalId : req.goalId;
  const key = "draft:" + hash(JSON.stringify([session, goalId]));
  const row = rows.find(x => x.request_hash === key);
  if (req.version !== (row ? hash(row.ciphertext) : null)) throw conflict();
  if (req.action === "save") {
    check(store, req.draft);
    if (!row && rows.length >= 12) throw new HttpError("conflict", "已有 12 份草稿，请先清理旧草稿。");
    const expires = now + 7 * 86400000;
    const nonce = randomBytes(NONCE_BYTES);
    const ciphertext = crypt("encrypt", key, expires, nonce, Buffer.from(JSON.stringify(req.draft)));
    db.run("INSERT OR REPLACE INTO goal_receipts(request_hash,session_hash,expires_ms,nonce,ciphertext) VALUES(?,?,?,?,?)",
      key, session, expires, nonce, ciphertext);
    return descriptor({ request_hash: key, expires_ms: expires, nonce, ciphertext }, goalId);
  }
  if (!row) throw conflict();
  if (req.action === "delete") {
    db.run("DELETE FROM goal_receipts WHERE request_hash=? AND session_hash=?", key, session);
    return { deleted: true };
  }
  let draft;
  try { draft = decode(row); } catch { throw conflict(); }
  // Even a stale draft is recoverable as text. Its original vector must still match to append.
  try { return { draft, title: check(store, draft), stale: false }; }
  catch { return { draft, stale: true }; }
}
