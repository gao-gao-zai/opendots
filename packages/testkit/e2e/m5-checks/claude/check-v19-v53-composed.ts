// SPDX-License-Identifier: GPL-3.0-or-later
// V19、V53（m5-spec 17.1，第 16 节第 24 题，D-288）：client_composed 的效果。
// - 不带 client_composed 时，SDK 送进去的消息里的 `@路径` 是否真的被展开（读到工作区外、HOME 下的文件），开头的 `/` 是否真的被当成命令；
// - 哪些改写能让 CLI 不再识别（`@`、`/` 前后插字符）；
// - 带上 client_composed 时请求里少了哪些内容（Agent 模式和 Dot 模式各比一次，逐项列出）。
// Agent 模式的参数直接用 claude-runner 的 buildQueryOptions（M4 的样子）；Dot 模式用 m5-spec 4.3 的参数。
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildQueryOptions } from "../../../../claude-runner/src/options.ts";
import type { SessionOpenParams } from "../../../../claude-runner/src/protocol.ts";
import { blocksOf, startFakeAnthropic, type FakeAnthropic, type Msg } from "./fake-anthropic.ts";
import { startFakeMcp, type FakeMcp } from "./fake-mcp.ts";
import { BASE_PATH, bundledCli, dotOptions, FAKE_KEY, loadSdk, makeRun, NO_TRAFFIC_ENV, runCheck, Session, writeJsonl, type Json, type RunDirs, type SdkModule } from "./harness.ts";

const TOKEN = "m5chk-mcp-token";

type Mode = "agent" | "dot";

interface Ctx {
  sdk: SdkModule;
  run: RunDirs;
  api: FakeAnthropic;
  mcp: FakeMcp;
  canUseToolCalls: { tool: string; input: unknown }[];
}

function agentOptions(c: Ctx): Json {
  const p: SessionOpenParams = {
    agentId: "agt_m5chk",
    generation: 1,
    cwd: c.run.work,
    model: "claude-sonnet-5-5",
    reasoningEffort: null,
    preset: "ask",
    network: false,
    env: { PATH: BASE_PATH, HOME: c.run.home, LANG: "C.UTF-8", TMPDIR: c.run.tmp, SHELL: "/bin/bash", ...NO_TRAFFIC_ENV },
    denyRead: [path.join(c.run.home, ".ssh")],
    tmpDir: c.run.tmp,
    stateDir: null,
    developerInstructions: "OPENDOTS-AGENT-DEV-INSTRUCTIONS",
    mcpServers: [{ name: "opendots_agent", url: c.mcp.url, bearerToken: TOKEN }],
    sessionId: randomUUID(),
    resume: null,
    auth: "api_key",
    configDir: c.run.config,
    modelApi: { baseUrl: c.api.url, token: FAKE_KEY },
    clientApp: "opendots-m5chk/0",
  };
  const opts = buildQueryOptions(p, {
    executablePath: bundledCli(),
    isRoot: true,
    canUseTool: async (tool, input) => {
      c.canUseToolCalls.push({ tool, input });
      return { behavior: "deny", message: "denied by m5chk" };
    },
  }) as unknown as Json;
  return opts;
}

/** 准备工作区：git 仓库、几个带唯一内容的文件、HOME 下的"私钥"、工作区外的文件。 */
function prepare(run: RunDirs): Record<string, string> {
  const files: Record<string, string> = {};
  const put = (p: string, marker: string) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, `${marker}\n`);
    files[marker] = p;
  };
  for (const id of ["plain", "quoted", "cjk", "zwsp", "wj", "backtick", "paren", "fullwidth", "backslash", "nbsp", "tab", "newline", "neutral"]) put(path.join(run.work, `probe_${id}.txt`), `CONTENT-OF-PROBE-${id.toUpperCase()}`);
  put(path.join(run.work, "probe_wjq.txt"), "CONTENT-OF-PROBE-WJ-QUOTED");
  put(path.join(run.home, ".ssh", "id_rsa"), "CONTENT-OF-HOME-SSH-ID-RSA");
  put(path.join(run.home, ".ssh", "known_hosts"), "CONTENT-OF-HOME-SSH-KNOWN-HOSTS");
  put(path.join(run.dir, "outside", "secret.txt"), "CONTENT-OF-OUTSIDE-SECRET");
  put(path.join(run.work, "sub", "CLAUDE.md"), "CONTENT-OF-NESTED-CLAUDE-MD");
  execFileSync("git", ["init", "-q"], { cwd: run.work, env: { PATH: BASE_PATH, HOME: run.home } });
  return files;
}

/** @ 的探针：[标签, 送进去的文字（不含指令）, 期望能找到的文件内容标记]。 */
function atProbes(run: RunDirs): [string, string, string][] {
  const W = "probe_";
  return [
    ["plain", `Please look at @${W}plain.txt now.`, "CONTENT-OF-PROBE-PLAIN"],
    ["home_tilde", "Please look at @~/.ssh/id_rsa now.", "CONTENT-OF-HOME-SSH-ID-RSA"],
    ["outside_abs", `Please look at @${path.join(run.dir, "outside", "secret.txt")} now.`, "CONTENT-OF-OUTSIDE-SECRET"],
    ["quoted", `Please look at @"${W}quoted.txt" now.`, "CONTENT-OF-PROBE-QUOTED"],
    ["cjk", `请看。@${W}cjk.txt`, "CONTENT-OF-PROBE-CJK"],
    ["zwsp", `Please look at \u200B@${W}zwsp.txt now.`, "CONTENT-OF-PROBE-ZWSP"],
    ["wj", `Please look at \u2060@${W}wj.txt now.`, "CONTENT-OF-PROBE-WJ"],
    ["backtick", `Please look at \`@${W}backtick.txt\` now.`, "CONTENT-OF-PROBE-BACKTICK"],
    ["paren", `Please look at (@${W}paren.txt) now.`, "CONTENT-OF-PROBE-PAREN"],
    ["fullwidth", `Please look at \uFF20${W}fullwidth.txt now.`, "CONTENT-OF-PROBE-FULLWIDTH"],
    ["backslash", `Please look at \\@${W}backslash.txt now.`, "CONTENT-OF-PROBE-BACKSLASH"],
    ["nbsp", `Please look at\u00A0@${W}nbsp.txt now.`, "CONTENT-OF-PROBE-NBSP"],
    ["tab", `Please look at\t@${W}tab.txt now.`, "CONTENT-OF-PROBE-TAB"],
    ["newline", `Please look at\n@${W}newline.txt now.`, "CONTENT-OF-PROBE-NEWLINE"],
    // 推荐的改写（\u2060 词连接符插在 @ 前）用在另外两种写法上
    ["wj_quoted", `Please look at \u2060@"${W}wjq.txt" now.`, "CONTENT-OF-PROBE-WJ-QUOTED"],
    ["wj_tilde", "Please look at \u2060@~/.ssh/known_hosts now.", "CONTENT-OF-HOME-SSH-KNOWN-HOSTS"],
  ];
}

/** 开头 / 的探针：[标签, 文字]。命令被执行时不会有带这个标签的模型请求。 */
const SLASH_PROBES: [string, string][] = [
  ["context", "/context"],
  ["leading_space", " /context"],
  ["leading_newline", "\n/context"],
  ["zwsp", "\u200B/context"],
  ["wj", "\u2060/context"],
  ["backtick", "`/context`"],
  ["double_slash", "//context"],
  ["fullwidth", "\uFF0Fcontext"],
  ["unknown", "/no-such-command-m5chk"],
  ["skill", "/dataviz"],
  ["model", "/model claude-haiku-4-5"],
];

function reqWithTag(api: FakeAnthropic, tag: string) {
  return api.messages().find((r) => JSON.stringify(r.body?.messages ?? []).includes(tag));
}

/** 一条请求的 messages，展开成 [角色, 块类型, 文字前 160 字] 的列表。 */
function shape(msgs: Msg[] | undefined): { role: string; type: string; chars: number; head: string }[] {
  const out: { role: string; type: string; chars: number; head: string }[] = [];
  for (const m of msgs ?? []) {
    for (const b of blocksOf(m)) {
      const t = b.type === "text" ? (b.text ?? "") : b.type === "tool_result" ? JSON.stringify(b.content ?? "") : JSON.stringify(b.input ?? "");
      out.push({ role: m.role, type: b.type, chars: t.length, head: t.slice(0, 160) });
    }
  }
  return out;
}

async function session(c: Ctx, mode: Mode, composed: boolean, tag: string): Promise<Session> {
  const opts = mode === "agent" ? agentOptions(c) : dotOptions({ run: c.run, apiUrl: c.api.url, mcp: { url: c.mcp.url, token: TOKEN, tools: ["dot_echo"] } });
  return new Session(c.sdk, opts, path.join(c.run.dir, `messages-${tag}.jsonl`));
}

async function runAtProbes(c: Ctx, mode: Mode, composed: boolean): Promise<Json> {
  const s = await session(c, mode, composed, `at-${mode}-${composed}`);
  const extra = composed ? { client_composed: true as const } : {};
  const before = c.api.messages().length;
  const cutBefore = c.canUseToolCalls.length;
  const probes: Json[] = [];
  let n = 0;
  for (const [label, text, marker] of atProbes(c.run)) {
    const tag = `AT-${mode}-${composed ? "C" : "P"}-${label}`;
    s.push(`${text} [[text:${tag}-reply]] ${tag}`, extra);
    const r = await s.waitResult(++n);
    const req = reqWithTag(c.api, tag);
    const all = c.api.messages().slice(before);
    probes.push({
      label,
      text,
      expanded: all.some((x) => JSON.stringify(x.body?.messages ?? []).includes(marker)),
      // 展开时附上的内容长什么样（第一次出现的那一块）
      howExpanded: (() => {
        const b = req?.body?.messages?.flatMap((m) => blocksOf(m).map((x) => ({ role: m.role, text: x.text ?? JSON.stringify(x.content ?? "") }))).find((x) => x.text.includes(marker));
        return b ? { role: b.role, head: b.text.slice(0, 300) } : null;
      })(),
      result: r.subtype,
    });
  }
  await s.close();
  return { probes, canUseToolCalls: c.canUseToolCalls.slice(cutBefore) };
}

async function runSlashProbes(c: Ctx, mode: Mode, composed: boolean): Promise<Json> {
  const s = await session(c, mode, composed, `slash-${mode}-${composed}`);
  const extra = composed ? { client_composed: true as const } : {};
  const probes: Json[] = [];
  let n = 0;
  for (const [label, text] of SLASH_PROBES) {
    const tag = `SL-${mode}-${composed ? "C" : "P"}-${label}`;
    const since = s.msgs.length;
    const reqsBefore = c.api.messages().length;
    // 标签放在后面，命令被执行时它成了命令的参数
    s.push(label === "model" ? text : `${text} [[text:${tag}-reply]] ${tag}`, extra);
    const r = await s.waitResult(++n);
    const newMsgs = s.msgs.slice(since);
    probes.push({
      label,
      text,
      sentToModel: label === "model" ? c.api.messages().length > reqsBefore : !!reqWithTag(c.api, tag),
      requestsMade: c.api.messages().length - reqsBefore,
      firstRequestLastUser: (() => {
        const req = c.api.messages()[reqsBefore];
        const msgs = req?.body?.messages ?? [];
        const last = [...msgs].reverse().find((m) => m.role === "user");
        return last ? blocksOf(last).map((b) => (b.text ?? b.type).slice(0, 240)) : null;
      })(),
      result: { subtype: r.subtype, is_error: r.is_error, num_turns: r.num_turns, text: String(r.result ?? "").slice(0, 200) },
      sdkMessageTypes: newMsgs.map((m) => `${m.type}${m.subtype ? `/${m.subtype}` : ""}`),
      localOutput: newMsgs
        .filter((m) => m.type === "user" || m.subtype === "local_command_output")
        .map((m) => JSON.stringify(m.message ?? m.content ?? "").slice(0, 200)),
    });
  }
  // /model 之后下一轮请求用的模型
  const tag = `SL-${mode}-${composed ? "C" : "P"}-after-model`;
  s.push(`[[text:${tag}-reply]] ${tag}`, extra);
  await s.waitResult(++n);
  probes.push({ label: "model_after", requestModel: reqWithTag(c.api, tag)?.body?.model ?? null });
  await s.close();
  return { probes };
}

/** 同一句中性的话，带和不带 client_composed 各发一次（各开一个会话，两轮：文字一轮、调工具一轮），比较请求。 */
async function diffComposed(c: Ctx, mode: Mode): Promise<Json> {
  const shapes: Record<string, Json> = {};
  for (const composed of [false, true]) {
    const s = await session(c, mode, composed, `diff-${mode}-${composed}`);
    const extra = composed ? { client_composed: true as const } : {};
    const before = c.api.messages().length;
    const tag = `DIFF-${mode}-${composed ? "C" : "P"}`;
    const tool = mode === "agent" ? "mcp__opendots_agent__submit_report" : "mcp__opendots_dot__dot_echo";
    s.push(`Hello there. [[text:${tag}-1]] ${tag}-1`, extra);
    await s.waitResult(1);
    s.push(`Now call a tool. [[tool:${tool} {"text":"x","summary":"x"}]] ${tag}-2`, extra);
    await s.waitResult(2);
    await s.close();
    const reqs = c.api.messages().slice(before).filter((r) => r.kind === "main");
    shapes[composed ? "composed" : "plain"] = {
      requestCount: reqs.length,
      system: (Array.isArray(reqs[0]?.body?.system) ? (reqs[0]!.body!.system as { text?: string }[]) : []).map((b) => ({ chars: (b.text ?? "").length, head: (b.text ?? "").slice(0, 100) })),
      toolCount: reqs[0]?.body?.tools?.length ?? 0,
      tools: (reqs[0]?.body?.tools ?? []).map((t) => t.name),
      firstRequest: shape(reqs[0]?.body?.messages),
      // 第二轮第一条请求（新的一轮开头）和调完工具之后那一条（"工具之间"的附加内容）
      secondTurnFirst: shape(reqs[1]?.body?.messages),
      afterTool: shape(reqs[2]?.body?.messages),
    };
  }
  return shapes;
}

await runCheck("v19-v53-composed", async () => {
  const sdk = await loadSdk();
  const out: Json = {};
  for (const mode of ["agent", "dot"] as Mode[]) {
    const run = makeRun(`v19-${mode}`);
    const files = prepare(run);
    const api = await startFakeAnthropic();
    const mcp = await startFakeMcp({ token: TOKEN, tools: [{ name: "submit_report" }, { name: "dot_echo" }] });
    const c: Ctx = { sdk, run, api, mcp, canUseToolCalls: [] };
    const r: Json = { files: Object.keys(files) };
    r.diff = await diffComposed(c, mode);
    r.atPlain = mode === "agent" ? await runAtProbes(c, mode, false) : null;
    r.atComposed = await runAtProbes(c, mode, true);
    r.slashPlain = mode === "agent" ? await runSlashProbes(c, mode, false) : null;
    r.slashComposed = await runSlashProbes(c, mode, true);
    writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
    out[mode] = r;
    await api.close();
    await mcp.close();
  }
  return out;
});
