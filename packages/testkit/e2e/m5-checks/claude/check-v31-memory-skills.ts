// SPDX-License-Identifier: GPL-3.0-or-later
// V31（m5-spec 17.1、4.3）：settings.autoMemoryEnabled: false 和 skills: [] 的效果。
// 同一个 Dot 会话参数，分别去掉这两项，看请求体里有没有记忆、技能相关的内容，init 里的 skills，配置目录里有没有记忆目录。
// 再拿 claude_code 预设对照一次（Agent 那边能看到记忆说明长什么样）。
import fs from "node:fs";
import path from "node:path";
import { startFakeAnthropic } from "./fake-anthropic.ts";
import { startFakeMcp } from "./fake-mcp.ts";
import { dotOptions, loadSdk, makeRun, runCheck, Session, type Json } from "./harness.ts";

const TOKEN = "m5chk-dot-mcp-token";

interface Variant {
  label: string;
  settings: "dot" | "none";
  skills: "empty" | "unset";
  preset?: boolean;
}

const VARIANTS: Variant[] = [
  { label: "dot (autoMemoryEnabled false, skills [])", settings: "dot", skills: "empty" },
  { label: "dot without settings", settings: "none", skills: "empty" },
  { label: "dot without skills", settings: "dot", skills: "unset" },
  { label: "dot without both", settings: "none", skills: "unset" },
  { label: "claude_code preset, autoMemoryEnabled false", settings: "dot", skills: "unset", preset: true },
  { label: "claude_code preset, no settings", settings: "none", skills: "unset", preset: true },
];

function grepAll(text: string, re: RegExp, max = 6): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  while ((m = g.exec(text)) && out.length < max) out.push(text.slice(Math.max(0, m.index - 80), m.index + 120).replace(/\s+/g, " "));
  return out;
}

await runCheck("v31-memory-skills", async () => {
  const sdk = await loadSdk();
  const api = await startFakeAnthropic();
  const mcp = await startFakeMcp({ token: TOKEN, tools: [{ name: "dot_echo" }] });
  const rows: Json[] = [];
  let i = 0;
  for (const v of VARIANTS) {
    const run = makeRun(`v31-${i++}`);
    const opts = dotOptions({ run, apiUrl: api.url, mcp: { url: mcp.url, token: TOKEN, tools: ["dot_echo"] } });
    if (v.settings === "none") delete opts.settings;
    if (v.skills === "unset") delete opts.skills;
    if (v.preset) opts.systemPrompt = { type: "preset", preset: "claude_code", append: "OPENDOTS-APPEND" };
    const before = api.requests.length;
    const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
    s.push(`Hello. [[text:ok]] V31-${i}`, { client_composed: true });
    await s.waitResult(1);
    s.push(`Again. [[text:ok2]] V31b-${i}`, { client_composed: true });
    await s.waitResult(2);
    await s.close();
    const mine = api.requests.slice(before).filter((r) => r.path === "/v1/messages");
    const body = JSON.stringify(mine.map((r) => ({ system: r.body?.system, messages: r.body?.messages })));
    const init: Json = s.inits()[0] ?? {};
    const projects = path.join(run.config, "projects");
    const dirs = fs.existsSync(projects) ? (fs.readdirSync(projects, { recursive: true }) as string[]).map(String) : [];
    rows.push({
      label: v.label,
      requests: mine.length,
      systemChars: mine[0] ? JSON.stringify(mine[0].body?.system ?? "").length : 0,
      firstMessagesChars: mine[0] ? JSON.stringify(mine[0].body?.messages ?? "").length : 0,
      memoryMentions: grepAll(body, /auto[- ]?memory|MEMORY\.md|memory director|# ?Memory|persistent memory/i),
      skillMentions: grepAll(body, /skills? (are )?available|Skill tool|<available_skills>|\/dataviz|dataviz/i),
      tools: (mine[0]?.body?.tools ?? []).map((t) => t.name),
      initSkills: init.skills,
      initSlashCommandsCount: Array.isArray(init.slash_commands) ? (init.slash_commands as unknown[]).length : null,
      initSlashCommandsSample: Array.isArray(init.slash_commands) ? (init.slash_commands as string[]).slice(0, 12) : null,
      initMemoryKeys: Object.keys(init).filter((k) => /memor/i.test(k)),
      configMemoryPaths: dirs.filter((d) => /memory/i.test(d)),
      configFiles: (fs.existsSync(run.config) ? (fs.readdirSync(run.config, { recursive: true }) as string[]).map(String) : []).filter((f) => !f.startsWith("projects/") || /memory/i.test(f)).slice(0, 30),
    });
  }
  await api.close();
  await mcp.close();
  return { variants: rows };
});
