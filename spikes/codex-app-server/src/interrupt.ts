// SPDX-License-Identifier: GPL-3.0-or-later
// Experiment 1b: turn/interrupt while a long shell command is running (contrast with turn/steer).
import { execSync } from "node:child_process";
import { AppServer, sleep, text } from "./client.ts";
import { EFFORT, threadParams } from "./common.ts";

const s = new AppServer("logs/interrupt.jsonl");
const mark = (what: string, extra: unknown = {}) => s.log("mark", { what, ...(extra as object) });
const sleepProcs = () => {
  try {
    return execSync("pgrep -af 'sleep 20' | grep -v pgrep || true").toString().trim();
  } catch {
    return "";
  }
};
await s.init();
const th = await s.request("thread/start", threadParams({ ephemeral: true }));
const threadId = th.thread.id;
const cmdStarted = s.waitFor("item/started", (n) => n.params.item.type === "commandExecution");
const done = s.waitFor("turn/completed", (n) => n.params.threadId === threadId, 240_000);
const t = await s.request("turn/start", {
  threadId,
  effort: EFFORT,
  input: text("Run exactly `sleep 20 && echo done` in the shell, then reply with only its output."),
});
await cmdStarted;
await sleep(3000);
mark("before interrupt", { procs: sleepProcs() });
const r = await s.request("turn/interrupt", { threadId, turnId: t.turn.id });
mark("interrupt acked", { r });
const fin = await done;
mark("turn completed", { status: fin.params.turn.status, error: fin.params.turn.error });
// Keep the app-server alive and watch whether the shell process is killed or runs to completion.
for (let i = 1; i <= 12; i++) {
  await sleep(2000);
  mark(`${2 * i}s after completed`, { alive: sleepProcs().split("\n").filter((l) => / sleep 20$/.test(l)).length });
}
s.close();
