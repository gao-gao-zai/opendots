// SPDX-License-Identifier: GPL-3.0-or-later
// V5（thread/resume 重发同样的 developerInstructions 会不会再加一条）、V7（关掉 Codex 自己加的上下文的几个键）、
// V8（cwd 在拒绝读取的目录里面）、V11（thread/turns/list 能不能对账）、V12（临时线程和普通线程并存、不留 rollout）。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dotParams } from "./v03-v10-turns.ts";
import { openEnv } from "./env.ts";
import { inputOf, inputSummary, itemText, type RecordedRequest } from "./fake-responses.ts";
import { walkFiles } from "./util.ts";

function countText(r: RecordedRequest | undefined, needle: string): number {
  if (!r) return -1;
  return inputOf(r.body).filter((i) => itemText(i).includes(needle)).length;
}

function devAndContext(r: RecordedRequest | undefined): string[] {
  if (!r) return [];
  return inputOf(r.body)
    .filter((i) => i.type !== "additional_tools")
    .map((i) => `${String(i.type)}/${String(i.role ?? "")}: ${itemText(i).replace(/\s+/g, " ").slice(0, 90)}`);
}

// ---------- V5 ----------

export async function checkV5(): Promise<unknown> {
  const env = await openEnv("v05-resume");
  try {
    const A = "DEV-INSTR-V5-A";
    const B = "DEV-INSTR-V5-B";
    const st = await env.s.request<{ thread: { id: string } }>("thread/start", dotParams(env, { developerInstructions: A }));
    const threadId = st.thread.id;
    await env.s.runTurn(threadId, "turn-1");
    const r1 = env.fake.modelRequests.at(-1);
    await env.s.runTurn(threadId, "turn-2-same-process");
    const r2 = env.fake.modelRequests.at(-1);
    await env.s.stop();
    const rows: Record<string, unknown>[] = [];
    const resumeWith = async (label: string, instr: string | null) => {
      const s = await env.restart();
      const p = { ...dotParams(env, { developerInstructions: instr ?? "" }), threadId, excludeTurns: true };
      if (instr === null) delete (p as Record<string, unknown>).developerInstructions;
      const res = await s.tryRequest("thread/resume", p);
      await s.runTurn(threadId, `after-${label}`);
      const r = env.fake.modelRequests.at(-1);
      rows.push({ label, resumeOk: res.ok, countA: countText(r, A), countB: countText(r, B), inputItems: inputOf(r?.body).length, devAndContext: devAndContext(r).slice(0, 40) });
      await s.stop();
    };
    await resumeWith("same-A", A);
    await resumeWith("same-A-again", A);
    await resumeWith("changed-B", B);
    await resumeWith("omitted", null);
    return {
      before: { countA_turn1: countText(r1, A), countA_turn2: countText(r2, A), turn1Items: devAndContext(r1), turn2Items: devAndContext(r2).length },
      resumes: rows,
    };
  } finally {
    await env.close();
  }
}

// ---------- V7 ----------

export async function checkV7(): Promise<unknown> {
  const env = await openEnv("v07-context");
  try {
    const cwd = join(env.root, "proj");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "AGENTS.md"), "AGENTS-MARKER-V7: always answer in French.\n");
    const cases: [string, Record<string, unknown>, boolean][] = [
      ["nothing set", {}, false],
      ["include_environment_context=false", { include_environment_context: false }, false],
      ["include_apps_instructions=false", { include_apps_instructions: false }, false],
      ["project_doc_max_bytes=0", { project_doc_max_bytes: 0 }, false],
      ["memories={generate_memories=false,use_memories=false}", { memories: { generate_memories: false, use_memories: false } }, false],
      ["all four (spec 3.2)", {}, true],
      ["all four + skills.include_instructions=false", { skills: { include_instructions: false } }, true],
      ["features.memories=true, use_memories=true", { features: { memories: true }, memories: { generate_memories: false, use_memories: true } }, false],
      ["features.memories=true, use_memories=false", { features: { memories: true }, memories: { generate_memories: false, use_memories: false } }, false],
    ];
    const out: Record<string, unknown> = {};
    for (const [label, extra, quiet] of cases) {
      const { features: f, ...rest } = extra as { features?: Record<string, boolean> };
      const p = dotParams(env, { quietContext: quiet, extraConfig: rest, ...(f ? { features: f } : {}) });
      (p as { cwd: string }).cwd = cwd;
      const n0 = env.fake.requests.length;
      const st = await env.s.tryRequest("thread/start", p);
      if (!st.ok) {
        out[label] = { error: st.error.message };
        continue;
      }
      await env.s.runTurn(String((st.result.thread as { id: string }).id), "hello");
      const r = env.fake.requests.slice(n0).find((q) => q.method === "POST");
      const all = JSON.stringify(r?.body ?? "");
      out[label] = {
        environmentContext: all.includes("<environment_context>"),
        agentsMd: all.includes("AGENTS-MARKER-V7"),
        appsInstructions: /apps_instructions|<apps>/i.test(all),
        skillsInstructions: all.includes("<skills_instructions>"),
        memoryText: /memor(y|ies)/i.test(devAndContext(r).join("\n")),
        items: devAndContext(r),
      };
    }
    return out;
  } finally {
    await env.close();
  }
}

// ---------- V8 ----------

export async function checkV8(): Promise<unknown> {
  const env = await openEnv("v08-cwd-denied");
  try {
    const data = join(env.root, "data");
    const work = join(data, "dots", "dot_1", "work");
    mkdirSync(work, { recursive: true });
    const out: Record<string, unknown> = {};
    const cases: [string, Record<string, string>][] = [
      ["deny data dir (cwd inside)", { [data]: "deny" }],
      ["deny data dir + read carve-out for cwd", { [data]: "deny", [work]: "read" }],
      ["deny the cwd itself", { [work]: "deny" }],
    ];
    for (const [label, fs] of cases) {
      const p = dotParams(env, { deny: [] }) as { cwd: string; config: Record<string, unknown> };
      p.cwd = work;
      p.config.permissions = { opendots_dot: { extends: ":read-only", filesystem: fs, network: { enabled: false } } };
      const st = await env.s.tryRequest("thread/start", p);
      if (!st.ok) {
        out[label] = { threadStart: "error", error: st.error.message };
        continue;
      }
      const t = await env.s.runTurn(String((st.result.thread as { id: string }).id), '[[CALL mcp__opendots_dot/echo {"msg":"v8"}]]');
      out[label] = { threadStart: "ok", sandbox: st.result.sandbox, profile: st.result.activePermissionProfile, cwd: st.result.cwd, turn: t.status, mcpReached: env.mcp.calls.some((c) => c.args.msg === "v8") };
    }
    return out;
  } finally {
    await env.close();
  }
}

// ---------- V11 ----------

export async function checkV11(): Promise<unknown> {
  const env = await openEnv("v11-turns-list");
  try {
    const st = await env.s.request<{ thread: { id: string } }>("thread/start", dotParams(env));
    const threadId = st.thread.id;
    await env.s.runTurn(threadId, "<opendots-batch id=\"b1\">MARK-V11-ONE</opendots-batch>");
    await env.s.runTurn(threadId, '[[CALL mcp__opendots_dot/echo {"msg":"v11"}]] <opendots-batch id="b2">MARK-V11-TWO</opendots-batch>');
    const out: Record<string, unknown> = {};
    for (const view of [undefined, "summary", "full"]) {
      const r = await env.s.tryRequest("thread/turns/list", { threadId, ...(view ? { itemsView: view } : {}) });
      const json = JSON.stringify(r);
      out[`loaded itemsView=${view ?? "(default)"}`] = {
        ok: r.ok,
        ...(r.ok ? {} : { error: r.error }),
        hasOne: json.includes("MARK-V11-ONE"),
        hasTwo: json.includes("MARK-V11-TWO"),
        turnCount: r.ok ? ((r.result.data as unknown[] | undefined)?.length ?? null) : null,
        keys: r.ok ? Object.keys(r.result) : [],
        sample: json.slice(0, 1500),
      };
    }
    await env.s.stop();
    const s2 = await env.restart();
    const r = await s2.tryRequest("thread/turns/list", { threadId, itemsView: "full" });
    const json = JSON.stringify(r);
    out["after restart, not resumed"] = { ok: r.ok, ...(r.ok ? {} : { error: r.error }), hasOne: json.includes("MARK-V11-ONE"), hasTwo: json.includes("MARK-V11-TWO") };
    await s2.stop();
    return out;
  } finally {
    await env.close();
  }
}

// ---------- V12 ----------

export async function checkV12(): Promise<unknown> {
  const env = await openEnv("v12-ephemeral");
  try {
    const sessions = join(env.h.codexHome, "sessions");
    const rollouts = () => walkFiles(env.h.codexHome).filter((f) => /rollout-.*\.jsonl$/.test(f));
    const normal = await env.s.request<{ thread: { id: string; path: string | null; ephemeral: boolean } }>("thread/start", dotParams(env));
    const eph = await env.s.request<{ thread: { id: string; path: string | null; ephemeral: boolean } }>("thread/start", { ...dotParams(env, { mcpUrl: null, developerInstructions: "SUMMARIZE-ONLY" }), ephemeral: true });
    const [a, b] = await Promise.all([env.s.runTurn(normal.thread.id, "normal-turn"), env.s.runTurn(eph.thread.id, "ephemeral-turn")]);
    const afterTurns = rollouts();
    const unsub = await env.s.tryRequest("thread/unsubscribe", { threadId: eph.thread.id });
    const afterUnsub = rollouts();
    const normal2 = await env.s.runTurn(normal.thread.id, "normal-turn-2");
    const list = await env.s.tryRequest("thread/list", {});
    const ephInList = JSON.stringify(list).includes(eph.thread.id);
    const resumeEph = await env.s.tryRequest("thread/resume", { threadId: eph.thread.id });
    const ephFiles = walkFiles(env.h.codexHome).filter((f) => f.includes(eph.thread.id));
    return {
      normal: { id: normal.thread.id, path: normal.thread.path, ephemeral: normal.thread.ephemeral, turn: a.status, turn2: normal2.status },
      ephemeral: { id: eph.thread.id, path: eph.thread.path, ephemeral: eph.thread.ephemeral, turn: b.status },
      rolloutsAfterTurns: afterTurns.map((f) => f.replace(sessions, "<sessions>")),
      unsubscribe: unsub,
      rolloutsAfterUnsubscribe: afterUnsub.map((f) => f.replace(sessions, "<sessions>")),
      filesMentioningEphemeralId: ephFiles,
      ephemeralInThreadList: ephInList,
      resumeEphemeralAfterUnsubscribe: resumeEph.ok ? "ok" : resumeEph.error.message,
      requestsPerThread: env.fake.modelRequests.map((r) => String(r.headers["thread-id"] ?? "")).reduce<Record<string, number>>((m, t) => ((m[t] = (m[t] ?? 0) + 1), m), {}),
      inputSummary: inputSummary(env.fake.modelRequests.find((r) => r.headers["thread-id"] === eph.thread.id)?.body).slice(-2),
    };
  } finally {
    await env.close();
  }
}
