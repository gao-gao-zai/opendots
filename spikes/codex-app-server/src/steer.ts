// SPDX-License-Identifier: GPL-3.0-or-later
// Experiment 1: turn/steer while a long shell command is running; two steers back to back;
// then turn/steer with no active turn.
import { writeFileSync } from "node:fs";
import { AppServer, RpcError, sleep, text } from "./client.ts";
import { EFFORT, threadParams } from "./common.ts";

// usage: node src/steer.ts [tag] [extra app-server args...]
const tag = process.argv[2] ?? "steer";
const s = new AppServer(`logs/${tag}.jsonl`, process.argv.slice(3));
const mark = (what: string, extra: unknown = {}) => s.log("mark", { what, ...(extra as object) });
await s.init();
const th = await s.request("thread/start", threadParams());
const threadId = th.thread.id;
writeFileSync(`logs/${tag}.thread`, threadId);

const cmdStarted = s.waitFor("item/started", (n) => n.params.item.type === "commandExecution");
const done = s.waitFor("turn/completed", (n) => n.params.threadId === threadId, 240_000);
const t = await s.request("turn/start", {
  threadId,
  effort: EFFORT,
  input: text("Run exactly `sleep 20 && echo done` in the shell, then reply with only its output."),
});
const turnId = t.turn.id;
await cmdStarted;
await sleep(3000);
mark("steer#1 sent");
const r1 = await s.request("turn/steer", { threadId, expectedTurnId: turnId, input: text("Also end your reply with the word BANANA.") });
mark("steer#1 acked", { r1 });
await sleep(1000);
mark("steer#2 sent");
const r2 = await s.request("turn/steer", { threadId, expectedTurnId: turnId, input: text("Also end your reply with the word CHERRY.") });
mark("steer#2 acked", { r2 });
const fin = await done;
mark("turn completed", { status: fin.params.turn.status });

for (const expectedTurnId of [turnId, "00000000-0000-0000-0000-000000000000"]) {
  try {
    const r = await s.request("turn/steer", { threadId, expectedTurnId, input: text("hello") });
    mark("idle steer accepted?!", { expectedTurnId, r });
  } catch (e) {
    mark("idle steer rejected", { expectedTurnId, code: (e as RpcError).code, message: (e as Error).message, data: (e as RpcError).data });
  }
}
await sleep(3000); // catch any late notifications
s.close();
