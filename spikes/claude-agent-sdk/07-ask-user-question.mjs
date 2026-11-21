// SPDX-License-Identifier: MIT
// (i) AskUserQuestion: what canUseTool receives, which answer shapes work, and whether it is still
// routed to canUseTool under bypassPermissions / dontAsk.
import { startSession, userMsg, brief, writeLog } from "./lib.mjs";

const Q = {
  questions: [
    { question: "Which database should we use?", header: "Database", multiSelect: false, options: [{ label: "SQLite", description: "embedded" }, { label: "Postgres", description: "server" }] },
    { question: "Which features do you want?", header: "Features", multiSelect: true, options: [{ label: "Search", description: "full text" }, { label: "Sync", description: "multi device" }] },
  ],
};
const ask = `[[tool:AskUserQuestion ${JSON.stringify(Q)}]]`;
const out = [];
for (const mode of (process.argv[2] ?? "default,bypassPermissions,dontAsk").split(",")) {
  const calls = [];
  let policy = "answer";
  const policies = {
    answer: (input) => ({ behavior: "allow", updatedInput: { ...input, answers: { "Which database should we use?": "SQLite", "Which features do you want?": "Search, Sync" } } }),
    answerAnnot: (input) => ({ behavior: "allow", updatedInput: { ...input, answers: { "Which database should we use?": "Postgres" }, annotations: { "Which features do you want?": { unanswered: "skipped" }, "Which database should we use?": { notes: "decided by OpenDots Dot" } } } }),
    noAnswers: (input) => ({ behavior: "allow", updatedInput: input }),
    deny: () => ({ behavior: "deny", message: "No one is available to answer; continue with your best judgement." }),
  };
  const s = await startSession(`07-ask-${mode}`, {
    envExtra: mode === "bypassPermissions" ? { IS_SANDBOX: "1" } : {},
    options: {
      permissionMode: mode,
      ...(mode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
      model: "claude-sonnet-5-5",
      canUseTool: async (toolName, input, o) => {
        calls.push({ policy, toolName, input, keys: Object.keys(o), title: o.title, decisionReason: o.decisionReason, suggestions: o.suggestions });
        return policies[policy](input);
      },
    },
  });
  out.push(`######## mode=${mode}`);
  const order = mode === "default" ? ["answer", "answerAnnot", "noAnswers", "deny"] : ["answer"];
  let n = 0;
  for (const p of order) {
    policy = p;
    const before = calls.length;
    s.input.push(userMsg(ask));
    const r = await s.waitResult(++n, 60000).catch((e) => ({ err: String(e) }));
    out.push(`## ${p}: asked=${calls.length > before} -> ${String(r?.result ?? r?.err).slice(0, 700)}`);
  }
  out.push("canUseTool first call: " + JSON.stringify(calls[0] ?? null).slice(0, 1500));
  const tr = s.msgs.filter((m) => m.type === "user" && Array.isArray(m.message.content) && m.message.content[0]?.type === "tool_result");
  for (const m of tr) out.push("tool_result to model: " + JSON.stringify(m.message.content[0].content).slice(0, 900) + " | tool_use_result=" + JSON.stringify(m.tool_use_result ?? null).slice(0, 400));
  await s.finish();
}
writeLog("07-ask-user-question.txt", out);
console.log(out.join("\n").slice(0, 12000));
process.exit(0);
