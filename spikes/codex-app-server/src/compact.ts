// SPDX-License-Identifier: GPL-3.0-or-later
// Experiment 3: thread/compact/start + thread/tokenUsage/updated, before/after compaction and after resume.
// phase "compact": resume the thread from steer.ts in a fresh app-server with a compact_prompt override,
//                  try an extra (non-schema) field on thread/compact/start, steer during compaction,
//                  then run one short turn.
// phase "resume":  fresh app-server, plain thread/resume, wait for usage, then one short turn.
import { readFileSync } from "node:fs";
import { AppServer, RpcError, sleep, text } from "./client.ts";
import { EFFORT } from "./common.ts";
import type { ThreadCompactStartParams } from "../gen/stable/v2/index.ts";

const phase = process.argv[2] ?? "compact";
const threadId = readFileSync("logs/steer.thread", "utf8").trim();
const s = new AppServer(`logs/compact-${phase}.jsonl`);
const mark = (what: string, extra: unknown = {}) => s.log("mark", { what, ...(extra as object) });
const tryReq = async <T,>(label: string, p: Promise<T>) => {
  try {
    const r = await p;
    mark(`${label} ok`, { r });
    return r;
  } catch (e) {
    mark(`${label} failed`, { code: (e as RpcError).code, message: (e as Error).message });
    return undefined;
  }
};
await s.init();

const shortTurn = async (prompt = "Reply with only: OK") => {
  const done = s.waitFor("turn/completed", (n) => n.params.threadId === threadId);
  await s.request("turn/start", { threadId, effort: EFFORT, input: text(prompt) });
  await done;
};

if (phase === "compact") {
  await s.request("thread/resume", {
    threadId,
    config: { compact_prompt: "Summarize the conversation. The summary MUST start with the exact line ZEBRA-42." },
  });
  mark("resumed; waiting 3s for unsolicited usage");
  await sleep(3000);

  const turnStarted = s.waitFor("turn/started", (n) => n.params.threadId === threadId);
  const compacted = s.waitFor("item/completed", (n) => n.params.item.type === "contextCompaction");
  const turnDone = s.waitFor("turn/completed", (n) => n.params.threadId === threadId);
  // Not in the schema: does the server reject unknown fields or silently ignore them?
  const withExtra = { threadId, instructions: "The summary MUST start with the exact line OKAPI-7." } as ThreadCompactStartParams;
  await tryReq("compact/start", s.request("thread/compact/start", withExtra));
  const ts = await turnStarted;
  await tryReq("steer during compaction", s.request("turn/steer", { threadId, expectedTurnId: ts.params.turn.id, input: text("hi") }));
  await compacted;
  mark("contextCompaction item completed");
  await turnDone;
  mark("compaction turn completed; waiting 3s");
  await sleep(3000);
  // Second compact request while idle right after: does it run again?
  await shortTurn();
  mark("post-compaction short turn done");
} else {
  await s.request("thread/resume", { threadId });
  mark("resumed; waiting 5s for unsolicited usage");
  await sleep(5000);
  // Weak probe (model self-report): the compaction summary itself is encrypted in the rollout.
  await shortTurn("Does any earlier context contain the token ZEBRA-42 or OKAPI-7? Answer with the token(s) found, or NONE.");
  mark("post-resume short turn done");
}
await sleep(2000);
s.close();
