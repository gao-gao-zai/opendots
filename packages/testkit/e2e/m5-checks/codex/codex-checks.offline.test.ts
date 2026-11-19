// SPDX-License-Identifier: GPL-3.0-or-later
// 可选：0 核对（m5-spec 第 14 节"0 核对"块、12.3、17.1）Codex 部分的关键结论，
// 对着本机装的 codex 0.169.0 的 app-server 和本机的假 Responses 服务再跑一遍，不调真模型。
//   npx vitest run --config packages/testkit/e2e/m5-checks/codex/vitest.config.ts
// 跳过的条件：建不了没有网络的命名空间（unshare -rn），或者装的不是 codex 0.169.0（版本也在命名空间里查）。
// 外层不碰 codex，只把这个文件放进只有 lo 的网络命名空间里再跑一遍；里面的进程环境从零拼（只有 PATH、临时 HOME、LANG），
// 你的 ~/.codex、密钥、代理设置都进不去。临时目录都在 /tmp/m5chk-vitest-* 下。
// 断言写的是 2026-11-19 在 0.169.0 上看到的样子；Codex 升级后哪条不过了，说明结论要重核（docs/spikes/m5-checks.md）。
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { assertOffline, CODEX_BIN, codexVersionOffline, netnsAvailable, TESTED_CODEX_VERSION } from "./app-server.ts";
import { checkV1 } from "./v01-tools.ts";
import { checkV1Catalog } from "./v01c-catalog.ts";
import { checkV10, checkV3, checkV4, checkV9 } from "./v03-v10-turns.ts";
import { checkV11, checkV12, checkV5, checkV7, checkV8 } from "./v05-v12-threads.ts";
import { checkV13, checkV15, checkV16, checkV49, checkV6 } from "./v06-v49-mcp.ts";
import { checkV14, checkV50, checkV51 } from "./v14-v51-sandbox.ts";
import { checkV41, checkV52 } from "./v41-v52-misc.ts";
import { checkUnseenTool } from "./dot-driver-real.ts";

// 结果是各项核对返回的 JSON，这里按字段直接取。
type J = any;

const IN_NETNS = process.env.OPENDOTS_M5CHK_IN_NETNS === "1";
const THIS_FILE = fileURLToPath(import.meta.url);
const CONFIG = fileURLToPath(new URL("./vitest.config.ts", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const BASE_PATH = "/usr/local/bin:/usr/bin:/bin";

/** 外层：能建命名空间、命名空间里查到的 codex 是 0.169.0。 */
const OUTER = !IN_NETNS && netnsAvailable() && codexVersionOffline() === TESTED_CODEX_VERSION;

/** 里层（已经在命名空间里）：直接查版本，环境从零拼。 */
function innerReady(): boolean {
  if (!IN_NETNS) return false;
  const r = spawnSync(CODEX_BIN, ["--version"], { encoding: "utf8", timeout: 20_000, env: { PATH: BASE_PATH, HOME: "/nonexistent-m5chk", CODEX_HOME: "/nonexistent-m5chk/.codex" } });
  return r.status === 0 && new RegExp(`codex-cli\\s+${TESTED_CODEX_VERSION.replace(/\./g, "\\.")}\\b`).test(r.stdout);
}
const INNER = innerReady();

const RESOURCE_TOOLS = ["list_mcp_resource_templates", "list_mcp_resources", "read_mcp_resource"];
/** "functions/function:list_mcp_resources" → "list_mcp_resources" */
const short = (t: string) => t.slice(t.lastIndexOf(":") + 1);
const shortSorted = (ts: string[]) => ts.map(short).sort();

describe.skipIf(!OUTER)("0 核对 Codex：放进网络命名空间", () => {
  it("在只有 lo 的网络命名空间里跑这个文件", async () => {
    const root = `/tmp/m5chk-vitest-${Date.now()}`;
    const home = join(root, "runner-home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const vitest = join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
    const child = spawn("unshare", ["-rn", "sh", "-c", 'ip link set lo up && exec "$@"', "sh", process.execPath, vitest, "run", "--config", CONFIG, THIS_FILE, "--maxWorkers=1"], {
      cwd: REPO_ROOT,
      env: { PATH: BASE_PATH, HOME: home, LANG: "C.UTF-8", NO_COLOR: "1", FORCE_COLOR: "0", OPENDOTS_M5CHK_IN_NETNS: "1", OPENDOTS_M5CHK_ROOT: root },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (out += d.toString("utf8")));
    const code = await new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
    expect(code, out.slice(-8000)).toBe(0);
    // 里面只跳过外层这一条，核对那组都跑了。
    expect(out, out.slice(-8000)).toMatch(/Tests\s+\d+ passed \| 1 skipped/);
  }, 1_800_000);
});

describe.skipIf(!INNER)("0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务）", () => {
  beforeAll(() => assertOffline());

  it("V1、V2：推荐的关法、改模型目录后只剩 3 个 MCP 资源工具；MCP 工具要用命名空间调", async () => {
    const r: J = await checkV1({ full: false });
    expect(r.unknownKeys["features.bogus_m5chk=false"].ok).toBe(true);
    expect(r.unknownKeys["features.bogus_m5chk=false"].warnings.join("\n")).toContain("unrecognized configuration setting");
    expect(r.unknownKeys["tools.update_plan=false"].ok).toBe(false);
    expect(r.unknownKeys["tools.update_plan=false"].error).toContain("UpdatePlanToolConfig");
    expect(r.recommendedResult["gpt-5.5"].nonDot).toEqual(["custom:apply_patch", ...RESOURCE_TOOLS.map((t) => `function:${t}`)]);
    expect(r.recommendedResult["gpt-6-luna"].nonDot).toContain("collaboration/function:spawn_agent");
    for (const [model, row] of Object.entries(r.catalogOverride) as [string, J][]) {
      expect(row.ok, model).toBe(true);
      expect(shortSorted(row.nonDot), model).toEqual(RESOURCE_TOOLS);
      expect(row.dotTools, model).toEqual(["mcp__opendots_dot/function:echo"]);
    }
    for (const [label, row] of Object.entries(r.mcpCall) as [string, J][]) {
      expect(row.namespaced.reached, label).toBe(true);
      expect(row.flat.reached, label).toBe(false);
      expect(row.flat.output, label).toContain("unsupported call: mcp__opendots_dot__echo");
    }
  });

  it("V1C：debug models 能离线拿到目录；目录条目的最少字段", async () => {
    const r: J = await checkV1Catalog();
    expect(r.debugModelsBundled.status).toBe(0);
    expect(r.debugModelsBundled.models).toContain("gpt-6-luna");
    expect(r.debugModelsRefreshOffline.sameAsBundled).toBe(true);
    for (const [model, row] of Object.entries(r.withDebugCatalog) as [string, J][]) expect(shortSorted(row.nonDotWithCatalog), model).toEqual(RESOURCE_TOOLS);
    expect(r.modelMissingFromOverride.ok).toBe(true);
    expect(r.minimalEntry.ok).toBe(true);
    expect(r.minimalEntry.requiredFields).toEqual(expect.arrayContaining(["slug", "shell_type", "truncation_policy", "base_instructions"]));
    expect(shortSorted(r.minimalEntry.nonDot)).toEqual(RESOURCE_TOOLS);
  });

  it("V3：MCP 工具执行期间插话，工具不取消，结果照样送回", async () => {
    const r: J = await checkV3();
    expect(r.steerWhileToolRunning).toBe(true);
    expect(r.mcpCancelled).toBe(false);
    expect(r.mcpItem.status).toBe("completed");
    expect(r.firstRequestWithResult.steerIncluded).toBe(true);
  });

  it("V4：一轮中本地压缩，压缩期间和刚结束时都能插话", async () => {
    const r: J = await checkV4();
    expect(r.midTurn.compactionStarted).toBe(true);
    expect(r.midTurn.compactionRequest.kind).toBe("compaction");
    expect(r.midTurn.steerDuring.ok).toBe(true);
    expect(r.midTurn.steerAfter.ok).toBe(true);
    expect(r.betweenTurns.requestKindsAfterSecondTurn).toEqual(["turn", "compaction", "turn"]);
  });

  it("V5：恢复时重发同样的 developerInstructions 不重复；换了也不生效", async () => {
    const r: J = await checkV5();
    const by = (l: string) => r.resumes.find((x: J) => x.label === l);
    expect(by("same-A")).toMatchObject({ resumeOk: true, countA: 1, countB: 0 });
    expect(by("changed-B")).toMatchObject({ resumeOk: true, countA: 1, countB: 0 });
  });

  it("V6：线程配置的 mcp_servers 按键合并；enabled=false 按线程关掉 config.toml 里的服务", async () => {
    const r: J = await checkV6();
    expect(r["thread mcp_servers = {} (empty table)"].status.cfg_stdio.runtimeStatus).toBe("connected");
    expect(r["no mcp_servers key in thread config"].call.mcpItem.error.message).toContain("approval policy is never");
    const off = r["+ cfg_stdio/cfg_http = {enabled=false} only"];
    expect(off.status.cfg_stdio.runtimeStatus).toBe("disabled");
    expect(off.status.cfg_http.runtimeStatus).toBe("disabled");
    expect(off.cfgStdioSpawns).toBe(0);
    expect(off.call.mcpItem).toBeNull();
    expect(r["+ cfg_stdio = {command=...} without enabled (override fields)"].cfgStdioThreadSpawns).toBeGreaterThan(0);
  });

  it("V7：include_environment_context、project_doc_max_bytes、skills.include_instructions 生效", async () => {
    const r: J = await checkV7();
    expect(r["nothing set"].environmentContext).toBe(true);
    expect(r["include_environment_context=false"].environmentContext).toBe(false);
    expect(r["project_doc_max_bytes=0"].agentsMd).toBe(false);
    expect(r["all four + skills.include_instructions=false"].skillsInstructions).toBe(false);
  });

  it("V8：cwd 在拒绝读取的目录里，thread/start 照收", async () => {
    const r: J = await checkV8();
    for (const [label, row] of Object.entries(r) as [string, J][]) expect(row, label).toMatchObject({ threadStart: "ok", turn: "completed", mcpReached: true });
  });

  it("V9：不下发阈值时，按目录 context_window 272000 的 90% 触发压缩", async () => {
    const r: J = await checkV9();
    expect(r.configRead.model_auto_compact_token_limit).toBeNull();
    const at = (n: number) => r.exact.find((x: J) => x.inputTokens === n).requestKinds;
    expect(at(244790)).not.toContain("compaction");
    expect(at(244795)).toContain("compaction");
  });

  it("V10：上下文超长 → contextWindowExceeded；额度 429 → usageLimitExceeded", async () => {
    const r: J = await checkV10();
    expect(r["response.failed context_length_exceeded"].turnError.codexErrorInfo).toBe("contextWindowExceeded");
    expect(r["HTTP 400 context_length_exceeded"].turnError.codexErrorInfo).toBe("contextWindowExceeded");
    expect(r["HTTP 429 insufficient_quota"].turnError.codexErrorInfo).toBe("usageLimitExceeded");
  });

  it("V11：thread/turns/list 能用，能找到 userMessage 的文字", async () => {
    const r: J = await checkV11();
    for (const [label, row] of Object.entries(r) as [string, J][]) expect(row, label).toMatchObject({ ok: true, hasOne: true, hasTwo: true });
  });

  it("V12：临时线程和普通线程并存，不留 rollout", async () => {
    const r: J = await checkV12();
    expect(r.normal.turn).toBe("completed");
    expect(r.ephemeral.turn).toBe("completed");
    expect(r.ephemeral.path).toBeNull();
    expect(r.rolloutsAfterUnsubscribe).toEqual(r.rolloutsAfterTurns);
    expect(r.ephemeralInThreadList).toBe(false);
  });

  it("V13：三个键都生效；少了 omit_tools_from 工具就看不见，少了 default_tools_approval_mode 就要审批", async () => {
    const r: J = await checkV13();
    for (const pl of ["never", "on-request", "untrusted"]) expect(r.calls[`full Dot entry / approvalPolicy=${pl}`], pl).toMatchObject({ reached: true, serverRequests: [] });
    expect(r.calls["no default_tools_approval_mode / approvalPolicy=never"].reached).toBe(false);
    expect(r.calls["no default_tools_approval_mode / approvalPolicy=on-request"].serverRequests).toEqual(["mcpServer/elicitation/request"]);
    expect(r.exposure["gpt-6-luna / recommended / full Dot entry"].mcpNamespaces).toEqual(["mcp__opendots_dot"]);
    expect(r.exposure["gpt-6-luna / recommended / no omit_tools_from"].mcpNamespaces).toEqual([]);
    expect(r.exposure["gpt-5.5 / recommended / full Dot entry"].hasToolSearch).toBe(false);
    expect(r.exposure["gpt-5.5 / recommended / no http_headers"].status.runtimeStatus).toBe("failed");
  });

  it("V14：已加载的线程 resume 换 cwd 不生效；先退订或重启后才生效；turn/start 的 cwd 生效", async () => {
    const r: J = await checkV14();
    expect(r.resumeLoadedSameProcess.cwd).toMatch(/work-a$/);
    expect(r.pwdAfterLoadedResume.output).toContain("work-a");
    expect(r.resumeAfterUnsubscribeSameProcess.cwd).toMatch(/work-b$/);
    expect(r.pwdAfterUnsubscribeResume.output).toContain("work-b");
    expect(r.turnStartCwdOverride.output).toContain("work-a");
    expect(r.resumeAfterRestart.cwd).toMatch(/work-c$/);
    expect(r.pwdAfterRestartResume.output).toContain("work-c");
  });

  it("V15：stdio MCP 子进程默认拿到 TMPDIR（只有 HOME、LANG、PATH、TMPDIR）", async () => {
    const r: J = await checkV15();
    expect(r.env_default.TMPDIR).toBe(r.appServerTMPDIR);
    expect(r.env_default.envKeys).toEqual(["HOME", "LANG", "PATH", "TMPDIR"]);
    expect(r.thread_stdio.TMPDIR).toBe(r.appServerTMPDIR);
    expect(r.env_set_tmpdir.TMPDIR).toContain("v15-tmpdir-custom");
  });

  it("V16（Codex 那半）：codex mcp add 的写法；tool_timeout_sec 生效", async () => {
    const r: J = await checkV16({ defaultTimeoutProbe: false });
    expect(r.addStdio.status).toBe(0);
    expect(r.configTomlAdded).toContain('args = ["/opt/opendots/mcp.js", "--flag", "value with space", "--port=3"]');
    expect(r.configTomlAdded).toContain('bearer_token_env_var = "OPENDOTS_MCP_TOKEN"');
    expect(r.addScopeUser.status).not.toBe(0);
    const t = r.toolTimeout["tool_timeout_sec=3, tool takes 5 s"];
    expect(t.item.status).toBe("failed");
    expect(t.item.error.message).toContain("timed out awaiting tools/call after 3s");
  });

  it("V49：凭据不进 CODEX_HOME 下的任何文件（对照：工具结果搜得到）", async () => {
    const r: J = await checkV49();
    for (const mode of ["header", "env"]) {
      expect(r[mode].mcpReached, mode).toBe(true);
      expect(r[mode].filesWithCredential, mode).toEqual([]);
      expect(r[mode].credentialSentToModel, mode).toBe(false);
      expect(r[mode].controlFilesWithToolResult.length, mode).toBeGreaterThan(0);
    }
  });

  it("V50：拒绝读 sessions、archived_sessions 后照常；但 SQLite 的 WAL 里还读得到别的线程；拒绝整个 CODEX_HOME 才读不到", async () => {
    const r: J = await checkV50();
    const d = r["deny sessions + archived_sessions"];
    expect(d.threadStart).toBe("ok");
    expect(d.lsSessions.output).toMatch(/cannot open directory|Permission denied/);
    expect(d.rolloutGrows).toBe(true);
    // 落在 WAL 里还是已经并进主库文件，看 SQLite 什么时候合并。
    expect(d.grepOtherThreadText.output).toMatch(/\.sqlite(-wal)?\b/);
    const all = r["deny whole CODEX_HOME"];
    expect(all.threadStart).toBe("ok");
    expect(all.lsCodexHome.exitCode).not.toBe(0);
    expect(all.grepOtherThreadText.output).not.toContain("sqlite");
    expect(all.rolloutGrows).toBe(true);
    expect(r.resumeDenied.ok).toBe(true);
  });

  it("V51：拒绝根目录后命令一律失败、Codex 照常；untrusted 让每条命令都先问客户端", async () => {
    const r: J = await checkV51();
    const root = r.deny["deny /"];
    expect(root).toMatchObject({ threadStart: "ok", mcpTurn: "completed", mcpReached: true, rolloutWritten: true });
    for (const [k, v] of Object.entries(root) as [string, J][]) {
      if (!v || typeof v !== "object" || !("exitCode" in v)) continue;
      expect(v.exitCode, k).not.toBe(0);
      expect(v.output, k).toContain("bwrap");
    }
    for (const key of ["read-only profile / untrusted", "deny / / untrusted"]) {
      for (const [k, v] of Object.entries(r.approvals[key]) as [string, J][]) {
        if (!v || typeof v !== "object" || !("approvalAsked" in v)) continue;
        expect(v.approvalAsked, `${key} ${k}`).toEqual(["item/commandExecution/requestApproval"]);
      }
    }
    for (const [k, v] of Object.entries(r.approvals["read-only profile / never"]) as [string, J][]) {
      if (v && typeof v === "object" && "approvalAsked" in v) expect(v.approvalAsked, k).toEqual([]);
    }
    expect(r.approvals["read-only profile / granular all true / experimentalApi=false"].threadStart).toContain("experimentalApi");
  });

  it("V41：自定义提供方下 account/read 一律读不出；内置提供方下 API 密钥登录读得出，别的进程登录要重启才看见", async () => {
    const r: J = await checkV41();
    expect(r.customProviderNoAuth.result).toMatchObject({ account: null, requiresOpenaiAuth: false });
    expect(r.afterApiKeyLogin.result.account).toBeNull();
    expect(r.authJsonAfterApiKey.auth_mode).toBe("apikey");
    expect(r.handWrittenChatgpt.read.result.account).toBeNull();
    expect(r.openaiProviderNoAuth.result).toMatchObject({ account: null, requiresOpenaiAuth: true });
    expect(r.openaiProviderAfterCliLogin.result.account).toBeNull();
    expect(r.openaiProviderAfterCliLoginRestart.result.account).toEqual({ type: "apiKey" });
    expect(r.openaiProviderAfterInProcessLogin.result.account).toEqual({ type: "apiKey" });
    expect(r.openaiProviderCorrupt.result.account).toBeNull();
  });

  it("V52：命名空间只有 lo；断网键 strict 下认得；连外网的只有插件同步，关 plugins 后一个都没有", async () => {
    const r: J = await checkV52();
    expect(r.netns.devices).toEqual(["lo"]);
    expect(r.strictConfigOfflineKeys.status).toBe(0);
    for (const [k, v] of Object.entries(r.strictConfigBogus) as [string, J][]) expect(v.status, k).not.toBe(0);
    if (typeof r.strace === "string") return; // 没有 strace
    const on = r.strace["offline keys in config.toml"];
    expect(on.dnsQueries).toContain("github.com");
    expect(on.programs.some((p: string) => p.includes("ls-remote https://github.com/openai/plugins.git"))).toBe(true);
    for (const k of ["offline keys + [features] plugins=false in config.toml", "no offline keys in config.toml; all on the command line + --disable plugins"]) {
      const v = r.strace[k];
      expect(v.dnsQueries, k).toEqual([]);
      expect(v.programs.filter((p: string) => p.includes("git")), k).toEqual([]);
      expect(v.dests.filter((d: J) => d.family === "AF_INET" && !String(d.addr).startsWith("127.0.0.1:<fake")), k).toEqual([]);
    }
  });

  it("看不见的工具（A-LOCK-1）：真的 Dot 驱动推断出代码模式的 exec，普通轮次不误报；不存在的工具也报、先说一句再调 exec 的报不出", async () => {
    const r: J = await checkUnseenTool();
    for (const side of [r.dotCatalog, r.rawCatalog]) expect(side.selfCheck.ok).toBe(true);
    const dot = r.dotCatalog.turns;
    for (const k of ["plain", "reasoningPlain", "mcp", "reasoningMcp", "commentaryMcp"]) expect(dot[k], k).toMatchObject({ status: "completed", unseen: 0 });
    // 多报的一类：模型调不存在的工具，Codex 回 unsupported call 再采样，和真的 exec 分不清。
    expect(dot.unsupportedCall).toMatchObject({ unseen: 1, unsupported: true, execRan: false });
    const raw = r.rawCatalog.turns;
    for (const k of ["plain", "mcp"]) expect(raw[k], k).toMatchObject({ status: "completed", unseen: 0 });
    for (const k of ["exec", "reasoningExec", "execThenMcp"]) expect(raw[k], k).toMatchObject({ unseen: 1, execRan: true });
    // 推出来的在下一次采样开头，exec 已经跑完了（事后的）；像运行时那样打断，后面一直不回的请求不用等。
    expect(raw.exec.kinds.slice(0, 4)).toEqual(["turn.started", "delivered", "usage", "item:builtin_tool:unseen_tool"]);
    expect(raw.execExecHang).toMatchObject({ unseen: 1, status: "interrupted" });
    // 漏报的一类：同一次采样里先有文字。
    expect(raw.commentaryExec).toMatchObject({ unseen: 0, execRan: true });
  });
});
