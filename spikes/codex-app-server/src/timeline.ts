// SPDX-License-Identifier: GPL-3.0-or-later
// Condense a JSONL protocol log into a timeline: elapsed ms, direction, method, key details.
// Streaming deltas are collapsed into a count per run.
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) throw new Error("usage: node src/timeline.ts logs/x.jsonl");
let deltaRun: { method: string; n: number; t0: number; t1: number } | null = null;
const flush = () => {
  if (deltaRun) console.log(`${String(deltaRun.t0).padStart(7)}..${deltaRun.t1}  in  ${deltaRun.method} x${deltaRun.n}`);
  deltaRun = null;
};
const clip = (s: string, n = 140) => (s.length > n ? s.slice(0, n) + "…" : s);

for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  const e = JSON.parse(line) as { t: number; dir: string; msg: Record<string, any> };
  const m = e.msg;
  const method: string = m.method ?? (m.error ? "<error>" : "<result>");
  if (/delta|outputDelta|summaryPartAdded/i.test(method)) {
    if (deltaRun && deltaRun.method === method) {
      deltaRun.n++;
      deltaRun.t1 = e.t;
    } else {
      flush();
      deltaRun = { method, n: 1, t0: e.t, t1: e.t };
    }
    continue;
  }
  flush();
  const p = m.params ?? {};
  let d = "";
  if (e.dir === "mark") d = JSON.stringify(m);
  else if (e.dir === "stderr") d = clip(m.line ?? "");
  else if (method.startsWith("item/")) {
    const it = p.item ?? {};
    d = `${it.type} ${it.id ?? ""}`;
    if (it.type === "commandExecution") d += ` status=${it.status} exit=${it.exitCode ?? ""} cmd=${clip(String(it.command ?? ""), 60)} out=${clip(JSON.stringify(it.aggregatedOutput ?? ""), 40)}`;
    if (it.type === "userMessage") d += ` ${clip(JSON.stringify(it.content?.map((c: any) => c.text)))}`;
    if (it.type === "agentMessage") d += ` ${clip(JSON.stringify(it.text ?? ""))}`;
  } else if (method === "thread/tokenUsage/updated") d = `turn=${p.turnId} total=${JSON.stringify(p.tokenUsage?.total)} last=${JSON.stringify(p.tokenUsage?.last)} window=${p.tokenUsage?.modelContextWindow}`;
  else if (method.startsWith("turn/")) d = `turn=${p.turn?.id ?? p.turnId ?? p.params?.turnId ?? ""} status=${p.turn?.status ?? ""} ${p.turn?.error ? JSON.stringify(p.turn.error) : ""} ${e.dir === "out" ? clip(JSON.stringify(p)) : ""}`;
  else if (method === "<result>" || method === "<error>") d = `id=${m.id} ${clip(JSON.stringify(m.result ?? m.error), 300)}`;
  else d = clip(JSON.stringify(p), 200);
  console.log(`${String(e.t).padStart(7)}  ${e.dir.padEnd(4)} ${method}  ${d}`);
}
flush();
