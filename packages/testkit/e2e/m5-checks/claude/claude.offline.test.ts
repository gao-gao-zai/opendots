// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5"0 核对"的 Claude 部分（m5-spec 12.3、14 第 0 块、17.1）：把各个核对脚本在没有外网的网络命名空间里跑一遍，
// 断言关键的观察结果。可选：钉住的 SDK（0.3.326，自带 CLI 2.1.326）不在、版本不对、不能用 `unshare -rn` 时整组跳过。
// 怎么跑：
//   npm install --prefix /tmp/m5chk-claude-sdk @anthropic-ai/claude-agent-sdk@0.3.326 @anthropic-ai/sdk@1.9.0 \
//     @modelcontextprotocol/sdk@1.32.2 zod@4.6.7 --ignore-scripts
//   pnpm exec vitest run --config packages/testkit/e2e/m5-checks/claude/vitest.config.ts
// SDK 放在别处时设 OPENDOTS_CLAUDE_SDK_DIR。M5CHK_CLAUDE_SLOW=1 时 V29 也跑"一直 429 / 529"两种（各要 3 分钟左右）。
// 模型请求全部打到脚本自己起的假接口（127.0.0.1），不用任何真的登录或密钥。
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bundledCli, SDK_DIR, sdkEntry, sdkVersion, TESTED_CLI_VERSION, TESTED_SDK_VERSION } from "./harness.ts";

const HERE = import.meta.dirname;
const NODE_HOME = "/tmp/m5chk-claude-run/node-home";
const OUT = "/tmp/m5chk-claude-out/vitest";

/** 在只有回环网卡的网络命名空间里跑一条命令。 */
function inNetns(argv: string[], env: Record<string, string> = {}, timeoutMs = 120_000) {
  return spawnSync("unshare", ["-rn", "sh", "-c", 'ip link set lo up && exec "$@"', "sh", ...argv], {
    encoding: "utf8",
    timeout: timeoutMs,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: NODE_HOME, LANG: "C.UTF-8", OPENDOTS_CLAUDE_SDK_DIR: SDK_DIR, M5CHK_CLAUDE_OUT: OUT, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
}

function skipReason(): string | null {
  if (process.platform !== "linux") return "not linux";
  if (!sdkEntry()) return `pinned SDK not installed under ${SDK_DIR}`;
  if (sdkVersion() !== TESTED_SDK_VERSION) return `SDK version ${sdkVersion()} is not ${TESTED_SDK_VERSION}`;
  const cli = bundledCli();
  if (!cli) return "bundled CLI missing";
  const probe = inNetns(["node", "-e", "const n=Object.keys(require('os').networkInterfaces());process.exit(n.every(x=>x==='lo')?0:3)"], {}, 30_000);
  if (probe.status !== 0) return `cannot use an isolated network namespace (unshare -rn): ${probe.stderr || probe.status}`;
  const v = inNetns([cli, "--version"], { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_AUTOUPDATER: "1", HOME: "/tmp/m5chk-claude-run/version-home" }, 60_000);
  if (!String(v.stdout).startsWith(TESTED_CLI_VERSION)) return `CLI version ${String(v.stdout).trim()} is not ${TESTED_CLI_VERSION}`;
  return null;
}

const reason = skipReason();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function check(script: string, env: Record<string, string> = {}, timeoutMs = 600_000): Any {
  const r = inNetns(["node", path.join(HERE, script)], env, timeoutMs);
  const line = String(r.stdout)
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("M5CHK-RESULT "));
  if (!line) throw new Error(`${script}: no result line (status ${r.status}, signal ${r.signal})\n${String(r.stderr).slice(-3000)}`);
  const res = JSON.parse(line.slice("M5CHK-RESULT ".length)) as Any;
  if (!res.ok) throw new Error(`${script} failed: ${res.error}`);
  return res;
}

const blockText = (blocks: Any[]): string => JSON.stringify(blocks);

describe.skipIf(reason !== null)(`m5 checks, Claude (SDK ${TESTED_SDK_VERSION} / CLI ${TESTED_CLI_VERSION})${reason ? ` — skipped: ${reason}` : ""}`, () => {
  it("V16 claude mcp add --scope user 写进配置目录的 .claude.json（没设 CLAUDE_CONFIG_DIR 时是 HOME/.claude.json）", () => {
    const r = check("check-v16-mcp-add.ts");
    for (const v of ["CLAUDE_CONFIG_DIR", "HOME only"]) {
      expect(r[v].add.code).toBe(0);
      expect(r[v].entry.opendots).toEqual({ type: "stdio", command: "/opt/opendots/node dir/node", args: ["/opt/opendots/opendots-mcp.mjs", "--token-file", "/home/u/.config/opendots/clients/tok_1.json"], env: {} });
      expect(r[v].addAgain.code).toBe(1);
    }
    expect(r.CLAUDE_CONFIG_DIR.configFile).toEqual(["<run>/config/.claude.json"]);
    expect(r["HOME only"].configFile).toEqual(["<run>/home/.claude.json"]);
  });

  it("V16 补充（5.10 第 4 点）你用 mcp add --scope user 加的 opendots，Dot 和 Agent 的参数下都不加载；放开 strictMcpConfig 时会加载", () => {
    const r = check("check-v16b-user-mcp-ignored.ts");
    const v = Object.fromEntries(r.rows.map((x: Any) => [x.variant, x]));
    for (const k of ["dot", "agent"]) {
      expect(v[k].userEntryStarted, k).toBe(false);
      expect(v[k].initMcpServers.map((s: Any) => s.name), k).not.toContain("opendots");
    }
    const ctl = v["control: strictMcpConfig false, settingSources [user]"];
    expect(ctl.userEntryStarted).toBe(true);
    expect(ctl.initMcpServers.find((s: Any) => s.name === "opendots").source).toBe("user");
  });

  it("V17、V18 tools: [] 加 dontAsk、写全名的 allowedTools：只剩 MCP 工具；名单外的被拒；内置工具都不存在", () => {
    const r = check("check-v17-v18-tools.ts");
    expect(r.dot.firstInit.tools).toEqual(["mcp__opendots_dot__dot_echo", "mcp__opendots_dot__dot_unlisted"]);
    expect(r.dot.firstInit.permissionMode).toBe("dontAsk");
    expect(r.dot.everyInitToolsSameAsFirst).toBe(true);
    expect(r.dot.requestToolsSets).toEqual([JSON.stringify(["mcp__opendots_dot__dot_echo", "mcp__opendots_dot__dot_unlisted"])]);
    const probe = (l: string) => r.dot.probes.find((p: Any) => p.label === l);
    expect(probe("allowed_mcp").mcpCalls).toEqual(["dot_echo"]);
    expect(probe("unlisted_mcp").mcpCalls).toEqual([]);
    expect(probe("unlisted_mcp").toolResults[0]).toMatch(/don't ask mode/);
    for (const l of ["bash", "read", "toolsearch", "ask", "task"]) expect(probe(l).toolResults[0]).toMatch(/No such tool available/);
    expect(r.dot.bashRan).toBe(false);
    // 不设 ENABLE_TOOL_SEARCH=false 时请求里多一个占位工具
    expect(r.toolsEmptyOnly.requestTools).toContain("DeferredToolPlaceholder");
    expect(r.oneshot.init.tools).toEqual([]);
    expect(r.oneshot.requestCount).toBe(1);
    expect(r.oneshot.sessionFilesWritten).toEqual([]);
  });

  it("V19、V53 不带 client_composed 时 @路径 和开头的 / 真的被处理；U+2060 挡得住；带上以后都不处理，请求的其余部分不变", () => {
    const r = check("check-v19-v53-composed.ts", {}, 1_200_000);
    const at = (mode: string, k: string) => Object.fromEntries(r[mode][k].probes.map((p: Any) => [p.label, p.expanded]));
    const plain = at("agent", "atPlain");
    for (const l of ["plain", "home_tilde", "outside_abs", "quoted", "cjk", "nbsp", "tab", "newline"]) expect(plain[l], l).toBe(true);
    for (const l of ["zwsp", "wj", "backtick", "paren", "fullwidth", "backslash", "wj_quoted", "wj_tilde"]) expect(plain[l], l).toBe(false);
    expect(r.agent.atPlain.canUseToolCalls).toEqual([]);
    for (const mode of ["agent", "dot"]) expect(Object.values(at(mode, "atComposed")).every((x) => x === false)).toBe(true);
    const slash = (mode: string, k: string) => Object.fromEntries(r[mode][k].probes.map((p: Any) => [p.label, p]));
    const sp = slash("agent", "slashPlain");
    expect(sp.context.requestsMade).toBe(0);
    expect(sp.model_after.requestModel).toBe("claude-haiku-4-5");
    for (const l of ["leading_space", "leading_newline", "zwsp", "wj", "backtick", "double_slash", "fullwidth"]) expect(sp[l].sentToModel, l).toBe(true);
    for (const mode of ["agent", "dot"]) {
      const sc = slash(mode, "slashComposed");
      expect(sc.context.requestsMade).toBe(1);
      expect(sc.model_after.requestModel).toBe("claude-sonnet-5-5");
      // 带和不带 client_composed，请求的 system、tools、消息结构一样
      const d = r[mode].diff;
      expect(d.composed.system).toEqual(d.plain.system);
      expect(d.composed.tools).toEqual(d.plain.tools);
      expect(d.composed.firstRequest.map((x: Any) => [x.role, x.type])).toEqual(d.plain.firstRequest.map((x: Any) => [x.role, x.type]));
    }
  });

  it("V19 每轮开头的附加内容：M4 的参数下改了读过的文件也没有附加，带不带 client_composed 一样", () => {
    const r = check("check-v19-turn-start.ts");
    for (const k of ["plain", "composed"]) {
      expect(r[k].editedContentSeen).toBe(false);
      expect(r[k].nestedClaudeMdSeen).toBe(false);
      expect(r[k].rootClaudeMdSeen).toBe(false);
    }
    expect(r.composed.turnTwoAdded).toEqual(r.plain.turnTwoAdded.map((x: string) => x));
  });

  it("V20、V21 next 插话带 client_composed 仍包成 system 消息；shouldQuery: false 不发请求，下一条带上", () => {
    const r = check("check-v20-v21-steer-append.ts");
    for (const k of ["steerComposed", "steerPlain"]) {
      expect(r[k].steerMessage.role).toBe("system");
      expect(r[k].steerMessage.text).toMatch(/^The user sent a new message while you were working:/);
      expect(r[k].mcpCallAborted).toBe(false);
    }
    expect(r.append.afterFirstAppend.requests).toBe(0);
    expect(r.append.afterFirstAppend.sdkMessages).toContain("result/success");
    expect(blockText(r.append.realRequestTail)).toContain("APPEND-ONLY-TEXT-1");
    expect(blockText(r.append.realRequestTail)).toContain("APPEND-ONLY-TEXT-2");
  });

  it("V22 SessionStart(compact) 手动、自动压缩后都触发；additionalContext 进 Environment 那条 system 消息；超过 1 万字存文件只留预览", () => {
    const r = check("check-v22-hooks.ts");
    const hooks = (k: string) => r[k].hookCalls.map((h: Any) => h.hook);
    for (const k of ["manual", "auto", "manualBig"]) expect(hooks(k)).toEqual(["PreCompact", "SessionStart(any)", "SessionStart(compact)", "PostCompact"]);
    expect(r.manual.compactRequest.hasManualInstructions).toBe(true);
    expect(r.manual.nextRequest.reseed.role).toBe("system");
    expect(r.manual.nextRequest.reseed.around).toContain("SessionStart hook additional context: RESEED-MANUAL-1");
    expect(r.auto.compactBoundary.compact_metadata.trigger).toBe("auto");
    expect(r.auto.compactRequest.hasPreCompactSysMsg).toBe(true);
    expect(r.auto.nextRequest.head.around).toContain("Preview (first 2KB)");
    expect(r.auto.nextRequest.tail).toBeNull();
    expect(r.manualBig.nextRequest.tail).toBeNull();
    expect(r.manual.result.num_turns).toBe(0);
  });

  it("V23、V30 getContextUsage(summary) 不发请求；1M 窗口的模型阈值 967000，200k 的 167000", () => {
    const r = check("check-v23-v30-context-usage.ts");
    expect(r.v23.requestsBySummaryBeforeTurn).toBe(0);
    expect(r.v23.requestsBySummaryAfterTurn).toBe(0);
    expect(r.v23.summaryKeys).toEqual(expect.arrayContaining(["autoCompactThreshold", "maxTokens", "rawMaxTokens", "totalTokens", "isAutoCompactEnabled"]));
    const m = Object.fromEntries(r.v30.perModel.map((x: Any) => [x.requested, x]));
    expect(m["claude-sonnet-5-5"].autoCompactThreshold).toBe(967000);
    expect(m["claude-haiku-4-5"].autoCompactThreshold).toBe(167000);
    expect(m["claude-opus-4-1"].resolved).toBe("claude-opus-5-5");
  });

  it("V24、V28、V25 只有字面的 1h 生效；FORCE_5M > 环境变量 > 设置 > ENABLE_1H；压缩请求看 SUBAGENT 那个变量；context_management 只有 clear_thinking", () => {
    const r = check("check-v24-v28-v25-cache.ts");
    const t = Object.fromEntries(r.ttl.map((x: Any) => [x.label, x]));
    const ttl1h = (l: string) => t[l].main.distinct.includes(JSON.stringify({ type: "ephemeral", ttl: "1h" }));
    expect(ttl1h("TTL=1h")).toBe(true);
    for (const l of ["nothing set", "TTL=5m", "TTL=3600", "TTL=60m", "TTL=1H", "FORCE_PROMPT_CACHING_5M=1 + TTL=1h", "TTL=5m + settings 1h", "TTL=5m + ENABLE_PROMPT_CACHING_1H=1", "settings 5m + ENABLE_PROMPT_CACHING_1H=1"]) expect(ttl1h(l), l).toBe(false);
    expect(ttl1h("settings.promptCacheTtl=1h")).toBe(true);
    expect(ttl1h("ENABLE_PROMPT_CACHING_1H=1")).toBe(true);
    expect(t["TTL=1h, compact"].compact.distinct).toEqual([JSON.stringify({ type: "ephemeral" })]);
    expect(t["TTL=1h + SUBAGENT_TTL=1h, compact"].compact.distinct).toEqual([JSON.stringify({ type: "ephemeral", ttl: "1h" })]);
    for (const m of r.contextManagement) for (const q of m.requests) expect(q.context_management).toEqual({ edits: [{ type: "clear_thinking_20251015", keep: "all" }] });
  });

  it("V26、V27 各轮、关掉恢复、杀掉恢复前后 system 和 tools 不变，messages 只追加；杀掉时在跑的工具恢复后补一条中断结果", () => {
    const r = check("check-v26-v27-resume.ts");
    expect(r.v26.systemIdentical.every(Boolean)).toBe(true);
    expect(r.v26.toolsIdentical.every(Boolean)).toBe(true);
    expect(r.v26.prefix.every((p: Any) => p.isPrefix)).toBe(true);
    expect(r.kill.pumpError).toMatch(/SIGKILL/);
    expect(r.afterKillResume.pairing.ok).toBe(true);
    expect(r.afterKillResume.slowToolResult).toMatch(/Tool call interrupted/);
    expect(r.afterKillResume.result.is_error).toBe(false);
  });

  it("V29 429、529 退避重试（默认 10 次）；x-should-retry: false 时 429、409 不重试；400 会去掉 beta 再试两次", () => {
    const only = process.env.M5CHK_CLAUDE_SLOW ? "" : "429x2,529x2,400-credit,budget-400,budget-429-noretry,budget-409-noretry,budget-402,400-once-sticky";
    const r = check("check-v29-errors.ts", only ? { M5CHK_V29_ONLY: only } : {}, 1_500_000);
    const c = Object.fromEntries(r.cases.map((x: Any) => [x.id, x]));
    expect(c["429x2"].retryEvents.map((e: Any) => e.error_status)).toEqual([429, 429]);
    expect(c["429x2"].retryEvents[0].max_retries).toBe(10);
    expect(c["529x2"].retryEvents.map((e: Any) => e.error)).toEqual(["overloaded", "overloaded"]);
    expect(c["400-credit"].attempts).toBe(1);
    expect(c["budget-400"].attempts).toBe(3);
    expect(c["budget-400"].retryEvents).toEqual([]);
    for (const id of ["budget-429-noretry", "budget-409-noretry", "budget-402"]) {
      expect(c[id].attempts, id).toBe(1);
      expect(c[id].result.is_error).toBe(true);
      expect(c[id].result.result).toContain("opendots_budget_cap:");
    }
    if (c["429-always"]) expect(c["429-always"].attempts).toBe(11);
  });

  it("V31 自定义系统提示词时请求里本来就没有记忆说明；autoMemoryEnabled: false 去掉 init 的 memory_paths；skills: [] 不改 init.skills", () => {
    const r = check("check-v31-memory-skills.ts");
    const v = Object.fromEntries(r.variants.map((x: Any) => [x.label, x]));
    expect(v["dot (autoMemoryEnabled false, skills [])"].memoryMentions).toEqual([]);
    expect(v["dot (autoMemoryEnabled false, skills [])"].initMemoryKeys).toEqual([]);
    expect(v["dot without settings"].initMemoryKeys).toEqual(["memory_paths"]);
    expect(v["claude_code preset, no settings"].memoryMentions.length).toBeGreaterThan(0);
    expect(v["claude_code preset, autoMemoryEnabled false"].memoryMentions).toEqual([]);
    expect(v["dot (autoMemoryEnabled false, skills [])"].initSkills).toEqual(v["dot without skills"].initSkills);
  });
});
