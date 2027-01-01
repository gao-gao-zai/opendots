// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 外部智能体（m4-spec 11.2 第一条）：纯函数直接测；卡片、抽屉、设置页用服务端渲染跑一遍
// （node 环境，数据事先放进查询缓存，假的客户端不会被调用）；runtime.updated、runtime.deleted 怎么改缓存。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  BUILTIN_RUNTIME_ID,
  CLAUDE_RUNTIME_ID,
  CODEX_RUNTIME_ID,
  CommandBody,
  DEEPSEEK_HARNESS_RUNTIME_ID,
  DEFAULT_SETTINGS,
} from "@opendots/contracts";
import type { AgentRuntime, RuntimeStatus, Settings, SystemInfo } from "@opendots/contracts";
import { applyCacheOps, planCacheOps } from "../../api/cacheUpdates.ts";
import { qk } from "../../api/keys.ts";
import { installOutcome } from "../../api/runtimes.ts";
import type { AcpRegistryEntry } from "../../api/runtimes.ts";
import { ServicesContext } from "../../api/services.ts";
import type { Services } from "../../api/services.ts";
import { parseHash } from "../../lib/router.ts";
import { stored } from "../../test/fixtures.ts";
import { GeneralSettings } from "./GeneralSettings.tsx";
import { LocalRuntimeForm, RegistryList, matchRegistry } from "./RuntimeAdd.tsx";
import { RuntimeCard } from "./RuntimeCard.tsx";
import type { RuntimeCardEnv } from "./RuntimeCard.tsx";
import { RuntimesSettings, runtimeDrawerItem } from "./RuntimesSettings.tsx";
import { gitVersion } from "./SystemInfoSection.tsx";
import { SettingsPage } from "./SettingsPage.tsx";
import {
  attentionText,
  builtinConfigOf,
  builtinModelPatch,
  builtinPositiveIntProblem,
  builtinSandboxNotice,
  canInstall,
  claudeConfigDir,
  claudeLoginCommand,
  defaultRuntimeOptions,
  emptyLaunchForm,
  envText,
  hasBlockingProblem,
  installMethods,
  knownSecretNames,
  launchFormFrom,
  launchFormProblems,
  launchFromForm,
  levelRows,
  localCreateBody,
  modelOptions,
  parseEnv,
  parseLines,
  proxyOffLaunch,
  realKeyInEnv,
  registryCreateBody,
  registryRuntimeName,
  runtimeNameProblem,
  runtimeStateView,
  secretEnvText,
  headerAction,
  kindTag,
  levelView,
  levelsFromForm,
  levelsProblem,
  needsSecret,
  normalizeEnv,
  normalizeLines,
  plainQuotes,
  probeLabel,
  secretEnvProblem,
  showModelRow,
  sourceText,
} from "./runtimeForm.ts";

const AT = "2026-11-18T10:00:00.000Z";

function status(over: Partial<RuntimeStatus> = {}): RuntimeStatus {
  return {
    state: "ready",
    version: null,
    versionMessage: null,
    models: [],
    efforts: [],
    supportedLevels: [],
    capabilities: null,
    message: null,
    probedAt: AT,
    ...over,
  };
}

function runtime(over: Partial<AgentRuntime> = {}): AgentRuntime {
  return {
    id: "rt_1",
    kind: "acp",
    name: "my-agent",
    machineId: null,
    remote: null,
    source: "local",
    enabled: false,
    accountId: "acc:rt_1",
    defaultModel: null,
    launch: { command: "my-agent", args: ["--acp"], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels: {} },
    modelApi: null,
    claude: null,
    builtin: null,
    antigravity: null,
    status: status({ state: "unknown", probedAt: null }),
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

const codex = runtime({
  id: CODEX_RUNTIME_ID,
  kind: "codex",
  name: "codex",
  source: "builtin",
  enabled: true,
  accountId: "acc:codex:default",
  launch: null,
  status: status({ version: "0.169.0", models: ["gpt-5.1-codex", "gpt-5.1-codex-mini"] }),
});
const claude = runtime({
  id: CLAUDE_RUNTIME_ID,
  kind: "claude",
  name: "claude",
  source: "builtin",
  launch: null,
  modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: null, useProxy: true },
  claude: { auth: "api_key", configDir: null, executable: null },
  status: status({ state: "not_installed", message: "还没装 Claude Agent SDK", probedAt: AT }),
});
const dsh = runtime({
  id: DEEPSEEK_HARNESS_RUNTIME_ID,
  kind: "acp",
  name: "deepseek-harness",
  source: "builtin",
  launch: { command: "dsh", args: ["--profile", "acp"], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels: {} },
  modelApi: { upstreamUrl: "https://api.deepseek.com/anthropic", secretName: "deepseek", useProxy: true, extraPaths: ["/v1/files"] },
});

function system(runtimes: AgentRuntime[]): SystemInfo {
  return {
    version: "0.4.0",
    dataDir: "/home/u/.local/share/opendots",
    platform: "linux",
    checks: { node: { version: "22.12.0", ok: true }, sqlite: { version: "3.47.0", fts5: true, trigram: true }, git: { version: "2.43.0", ok: true } },
    codex: { version: "0.169.0", loggedIn: true, models: ["gpt-5.1-codex"], windowsSandbox: null, message: null },
    maxConcurrentAgents: 6,
    runningAgents: 1,
    runtimes,
  };
}

const never = () => {
  throw new Error("测试里不该发请求");
};

function setup(runtimes: AgentRuntime[], settings: Settings = DEFAULT_SETTINGS, fill: (qc: QueryClient) => void = () => {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), settings);
  qc.setQueryData(qk.dots(), { items: [], nextCursor: null });
  qc.setQueryData(qk.runtimes(), { items: runtimes, nextCursor: null });
  qc.setQueryData(qk.system(), system(runtimes));
  fill(qc);
  const services = {
    api: { url: (p: string) => p, get: never, getText: never, post: never, command: never },
    live: { isLive: () => true },
    queryClient: qc,
  } as unknown as Services;
  return (el: ReactElement) =>
    renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, el)));
}

describe("状态和安装", () => {
  it("状态点和字：可用、要登录、没装、出错、未知、检测中；停用的不管检测结果一律灰点已停用", () => {
    const on = (st: RuntimeStatus["state"]) => runtime({ enabled: true, status: status({ state: st }) });
    expect(runtimeStateView(on("ready"), false)).toEqual({ kind: "run", label: "可用" });
    expect(runtimeStateView(on("needs_auth"), false)).toEqual({ kind: "wait", label: "要登录" });
    expect(runtimeStateView(on("not_installed"), false)).toEqual({ kind: "idle", label: "没装" });
    expect(runtimeStateView({ enabled: true, status: {
      ...on("not_installed").status, diagnostic: { reason: "not_found", nextAction: "核对 PATH" },
    } }, false)).toEqual({ kind: "idle", label: "未找到程序" });
    expect(runtimeStateView(on("error"), false)).toEqual({ kind: "err", label: "出错" });
    expect(runtimeStateView(runtime({ enabled: true }), false)).toEqual({ kind: "idle", label: "未知" });
    expect(runtimeStateView(on("error"), true)).toEqual({ kind: "todo", label: "检测中" });
    expect(runtimeStateView({ ...codex, enabled: false }, false)).toEqual({ kind: "idle", label: "已停用" });
    expect(runtimeStateView({ ...codex, enabled: false }, true)).toEqual({ kind: "todo", label: "检测中" });
  });

  it("头上的按钮只在要你做点什么时露：没装的安装（不归 OpenDots 装的检测），出错、要登录的检测，注册表刚添加的安装", () => {
    const on = (rt: AgentRuntime, st: RuntimeStatus["state"]) => ({ ...rt, enabled: true, status: status({ state: st }) });
    expect(headerAction(on(claude, "not_installed"))).toBe("install");
    expect(headerAction(on(dsh, "not_installed"))).toBe("install");
    expect(headerAction(on(dsh, "ready"))).toBeNull();
    expect(headerAction(on(dsh, "error"))).toBe("probe");
    expect(headerAction(on(codex, "needs_auth"))).toBe("probe");
    // 本地命令、Codex 不归 OpenDots 装：自己装好后检测
    expect(headerAction(on(runtime(), "not_installed"))).toBe("probe");
    expect(headerAction(on(codex, "not_installed"))).toBe("probe");
    // 停用的不催；注册表刚添加、还没检测过的例外（下一步就是装）
    expect(headerAction({ ...claude, enabled: false })).toBeNull();
    const reg = runtime({ source: "registry", launch: { ...runtime().launch!, registryId: "gemini-cli", registryVersion: "1.0.0" } });
    expect(headerAction(reg)).toBe("install");
    expect(headerAction({ ...reg, status: status({ state: "ready" }) })).toBeNull();
    expect(probeLabel(reg)).toBe("检测");
    expect(probeLabel(codex)).toBe("重新检测");
  });

  it("默认模型一行：启用着、检测出了结果才露；要选密钥的认得出", () => {
    expect(showModelRow(codex)).toBe(true);
    expect(showModelRow({ ...codex, enabled: false })).toBe(false);
    expect(showModelRow({ ...codex, status: status({ state: "unknown" }) })).toBe(false);
    expect(showModelRow({ ...codex, status: status({ state: "not_installed" }) })).toBe(false);
    expect(showModelRow({ ...codex, status: status({ state: "error" }) })).toBe(true);
    const ag = { auth: "api_key" as const, configDir: null, executable: null, sandbox: true };
    expect(needsSecret(runtime({ kind: "antigravity", antigravity: ag }))).toBe(true);
    expect(needsSecret(runtime({ kind: "antigravity", antigravity: { ...ag, auth: "oauth" } }))).toBe(false);
    expect(needsSecret(claude)).toBe(true);
    expect(needsSecret({ ...claude, modelApi: null, claude: { auth: "subscription", configDir: "/x", executable: null } })).toBe(false);
    expect(needsSecret(dsh)).toBe(false);
    expect(needsSecret(runtime())).toBe(false);
    expect(needsSecret(codex)).toBe(false);
  });

  it("标题旁最多一个种类标签：和名字重复的不标", () => {
    expect(kindTag(codex)).toBeNull();
    expect(kindTag(claude)).toBeNull();
    expect(kindTag(dsh)).toBeNull();
    expect(kindTag({ ...claude, name: "work" })).toBe("Claude Code");
    expect(kindTag(runtime())).toBe("ACP 智能体");
    expect(kindTag(runtime({ name: "a" }))).toBe("ACP 智能体");
    expect(sourceText(runtime({ source: "registry", launch: { ...runtime().launch!, registryId: "gemini-cli", registryVersion: "1.0.0" } }))).toBe("注册表（gemini-cli 1.0.0）");
    expect(sourceText(runtime())).toBe("本地命令");
  });

  it("要留意的一句：Codex 没登录给办法；可用、未知、正在安装、停用的不说", () => {
    expect(attentionText({ ...codex, status: status({ state: "needs_auth", message: "未登录" }) })).toContain("codex login");
    expect(attentionText({ ...claude, enabled: true })).toBe("还没装 Claude Agent SDK");
    expect(attentionText(claude)).toBeNull();
    expect(attentionText(codex)).toBeNull();
    expect(attentionText(runtime({ enabled: true, status: status({ state: "unknown", message: "x" }) }))).toBeNull();
    expect(attentionText(runtime({ enabled: true, status: status({ state: "not_installed", message: "正在安装……" }) }))).toBeNull();
  });

  it("安装的轮询结果：finishedAt 变了才算这一次的；要确认校验和的单独认出来", () => {
    const last = { ok: false, message: "没有 sha256", needsChecksumConfirm: true, finishedAt: "t2" };
    expect(installOutcome(null, null)).toBeNull();
    expect(installOutcome("t2", last)).toBeNull();
    expect(installOutcome("t1", last)).toEqual({ kind: "confirm", message: "没有 sha256" });
    expect(installOutcome(null, { ...last, needsChecksumConfirm: false, message: "npm 出错" })).toEqual({ kind: "failed", message: "npm 出错" });
    expect(installOutcome(null, { ...last, needsChecksumConfirm: false, message: null })).toEqual({ kind: "failed", message: "安装失败" });
    expect(installOutcome(null, { ok: true, message: "装好了", needsChecksumConfirm: false, finishedAt: "t3" })).toEqual({ kind: "done", message: "装好了" });
  });
});

describe("默认条目、模型、档位", () => {
  it("默认外部智能体只列启用、可用的；现在设的不可用也列出来并标上", () => {
    const off = runtime({ id: "rt_off", name: "off", status: status() });
    expect(defaultRuntimeOptions([codex, claude, dsh, off], CODEX_RUNTIME_ID)).toEqual([{ value: CODEX_RUNTIME_ID, label: "codex" }]);
    expect(defaultRuntimeOptions([codex, claude], CLAUDE_RUNTIME_ID)).toEqual([
      { value: CLAUDE_RUNTIME_ID, label: "claude（现在不可用）" },
      { value: CODEX_RUNTIME_ID, label: "codex" },
    ]);
  });

  it("默认模型：第一项用它自己的默认；设了但检测结果里没有的也列出来", () => {
    expect(modelOptions(["a", "b"], null).map((o) => o.value)).toEqual(["", "a", "b"]);
    expect(modelOptions(["a"], "z")).toContainEqual({ value: "z", label: "z（检测结果里没有）" });
  });

  it("档位按条目展开（m4-spec 3.2）：Codex 每步审批降为只读；Claude 四档都支持；其他 ACP 只有完全访问和填了的", () => {
    const c = levelRows(codex);
    expect(c.map((r) => [r.label, r.supported])).toEqual([
      ["只读", true],
      ["每步审批", false],
      ["工作区可写", true],
      ["完全访问", true],
    ]);
    expect(c[1]!.text).toBe("不支持，降为只读");
    expect(c[0]!.text).toBe("写的范围有系统沙箱，断网，能拒绝读取");
    expect(c[0]!.approval).toBe(false);
    expect(c[3]!.approval).toBe(true);
    expect(levelRows(claude).every((r) => r.supported)).toBe(true);
    expect(levelRows(claude)[0]!.text).toContain("靠 Claude 自己的权限规则");
    expect(levelRows(dsh)[2]!.text).toBe("写的范围有系统沙箱，能联网，挡不住读文件");
    const acp = levelRows(runtime());
    expect(acp.map((r) => r.supported)).toEqual([false, false, false, true]);
    expect(acp[0]!.text).toBe("不支持");
    const filled = levelRows(runtime({ launch: { ...runtime().launch!, levels: { read_only: { modeId: "plan", env: {}, args: [] } } } }));
    expect(filled[0]!.supported).toBe(true);
    expect(filled[0]!.text).toContain("由智能体自己实现");
    expect(filled[1]!.text).toBe("不支持，降为只读");
  });

  it("几档约束强度一样的（Claude 的前三档）：那句话只在列表下面写一次", () => {
    const v = levelView(claude);
    expect(v.shared).toHaveLength(1);
    expect(v.shared[0]!.labels).toBe("只读、每步审批、工作区可写");
    expect(v.shared[0]!.text).toContain("靠 Claude 自己的权限规则");
    expect(v.rows.filter((r) => r.text.includes("靠 Claude 自己的权限规则"))).toHaveLength(0);
    expect(v.rows[3]!.text).toBe(levelRows(claude)[3]!.text);
    // Codex 的只读、工作区可写也一样（系统沙箱，断网）；不支持的照样写降成哪一档
    expect(levelView(codex).shared).toEqual([{ labels: "只读、工作区可写", text: "写的范围有系统沙箱，断网，能拒绝读取" }]);
    expect(levelView(codex).rows.map((r) => r.text)).toEqual(["支持", "不支持，降为只读", "支持", levelRows(codex)[3]!.text]);
    // 只有一档支持的：不合并
    expect(levelView(runtime()).shared).toEqual([]);
    expect(levelView(runtime()).rows).toEqual(levelRows(runtime()));
  });
});

describe("密钥和代理（m4-spec 9.2）", () => {
  it("真密钥进环境变量：关了代理；没经模型接口又填了放进环境变量的密钥；经代理时放进环境变量的密钥用不上", () => {
    expect(realKeyInEnv(dsh)).toBe(false);
    expect(realKeyInEnv({ ...dsh, modelApi: { ...dsh.modelApi!, useProxy: false } })).toBe(true);
    expect(realKeyInEnv(runtime())).toBe(false);
    expect(realKeyInEnv(runtime({ launch: { ...runtime().launch!, secretEnv: { OPENAI_API_KEY: "openai" } } }))).toBe(true);
    expect(realKeyInEnv({ ...dsh, launch: { ...dsh.launch!, secretEnv: { DEEPSEEK_API_KEY: "deepseek" } } })).toBe(false);
    expect(realKeyInEnv({ ...claude, claude: { auth: "subscription", configDir: "/x", executable: null }, modelApi: null })).toBe(false);
    expect(secretEnvText({ A: "k1", B: "k2" })).toBe("A（密钥 k1）、B（密钥 k2）");
  });

  it("关代理时把选好的密钥放进它认的环境变量：dsh 是 DEEPSEEK_API_KEY，其他 ACP 是 tokenEnv", () => {
    expect(proxyOffLaunch(dsh)).toMatchObject({ env: "DEEPSEEK_API_KEY", secret: "deepseek", launch: { secretEnv: { DEEPSEEK_API_KEY: "deepseek" } } });
    const acp = runtime({ modelApi: { upstreamUrl: "https://x", secretName: "k", useProxy: true, tokenEnv: "MY_KEY", baseUrlEnv: "MY_URL" } });
    expect(proxyOffLaunch(acp)?.launch.secretEnv).toEqual({ MY_KEY: "k" });
    expect(proxyOffLaunch({ ...acp, modelApi: { ...acp.modelApi!, secretName: null } })).toBeNull();
    expect(proxyOffLaunch({ ...dsh, launch: { ...dsh.launch!, secretEnv: { DEEPSEEK_API_KEY: "other" } } })).toBeNull();
    expect(proxyOffLaunch(claude)).toBeNull();
  });

  it("密钥名候选：各处引用过的名字，去重、排序，格式不对的不要", () => {
    expect(
      knownSecretNames({
        providers: [{ apiKeySecret: "openai" }, { apiKeySecret: null }],
        dots: [{ model: { apiKeySecret: "anthropic" } }],
        runtimes: [dsh, runtime({ launch: { ...runtime().launch!, secretEnv: { K: "openai" } } })],
        extra: ["bad name"],
      }),
    ).toEqual(["anthropic", "deepseek", "openai"]);
  });

  it("订阅登录：条目自己的配置目录和登录命令（m4-spec 5.6）", () => {
    expect(claudeConfigDir("/data/", "linux", "rt:claude")).toBe("/data/claude/rt_claude/config");
    expect(claudeConfigDir("C:\\od", "win32", "rt:claude")).toBe("C:\\od\\claude\\rt_claude\\config");
    expect(claudeLoginCommand("/data/claude/rt_claude/config", "linux", null)).toBe("CLAUDE_CONFIG_DIR=/data/claude/rt_claude/config claude");
    expect(claudeLoginCommand("/my data/c", "linux", "/opt/claude")).toBe("CLAUDE_CONFIG_DIR='/my data/c' /opt/claude");
    expect(claudeLoginCommand("C:\\od\\c", "win32", null)).toBe('$env:CLAUDE_CONFIG_DIR="C:\\od\\c"; & "claude"');
  });
});

describe("注册表和本地命令", () => {
  const entry: AcpRegistryEntry = {
    id: "gemini-cli",
    name: "Gemini CLI",
    version: "0.9.0",
    description: "Google 的命令行智能体",
    repository: null,
    website: null,
    authors: [],
    license: "Apache-2.0",
    licenseUrl: null,
    icon: null,
    distribution: { npx: { package: "@google/gemini-cli" }, binary: { "linux-x86_64": { archive: "https://x", sha256: null, cmd: "gemini" } } },
  };

  it("注册表条目的名字：从编号取能用的字，重名加后缀", () => {
    expect(registryRuntimeName("gemini-cli", [])).toBe("gemini-cli");
    expect(registryRuntimeName("gemini-cli", ["Gemini-CLI"])).toBe("gemini-cli-2");
    expect(registryRuntimeName("gemini-cli", ["gemini-cli", "gemini-cli-2"])).toBe("gemini-cli-3");
    expect(registryRuntimeName("@org/agent.acp", [])).toBe("org-agent-acp");
    expect(registryRuntimeName("x".repeat(60), [])).toHaveLength(40);
    expect(runtimeNameProblem(registryRuntimeName("@@@", []))).toBeNull();
  });

  it("从注册表添加的请求体合 runtime.create 的 schema，记下注册表编号和版本", () => {
    const body = registryCreateBody(entry, ["codex"]);
    expect(body).toMatchObject({ kind: "acp", source: "registry", name: "gemini-cli", launch: { registryId: "gemini-cli", registryVersion: "0.9.0" } });
    expect(() => CommandBody.parse({ type: "runtime.create", payload: body })).not.toThrow();
    expect(installMethods(entry)).toEqual(["npx", "二进制"]);
    expect(matchRegistry(entry, "google")).toBe(true);
    expect(matchRegistry(entry, "claude")).toBe(false);
  });

  it("多行文本：参数一行一个，环境变量 名字=值，看着像密钥的提醒", () => {
    expect(parseLines(" --acp \n\n-v ")).toEqual(["--acp", "-v"]);
    expect(parseEnv("A=1\n B = x=y \n\nbad line\n1X=2")).toEqual({ env: { A: "1", B: "x=y" }, bad: ["bad line", "1X=2"] });
    expect(envText({ A: "1", B: "2" })).toBe("A=1\nB=2");
  });

  it("卡片里自己保存的几栏：改没改按规整后的比，写错的不交", () => {
    expect(normalizeLines(" --acp \n\n-v\n")).toBe(normalizeLines("--acp\n-v"));
    expect(normalizeEnv("B=2\n A = 1 ")).toBe("B=2\nA=1");
    expect(normalizeEnv("oops")).toBe("oops");
    expect(secretEnvProblem("DEEPSEEK_API_KEY=deepseek")).toBeNull();
    expect(secretEnvProblem("oops")).toContain("oops");
    expect(secretEnvProblem("A=has space")).toBe("密钥名不能有空格和斜杠");
    const on = { on: true, modeId: " plan ", args: "-r\n", env: "X=1" };
    const off = { on: false, modeId: "x", args: "", env: "" };
    expect(levelsFromForm({ read_only: on, ask: off })).toEqual({ read_only: { modeId: "plan", args: ["-r"], env: { X: "1" } } });
    expect(levelsProblem({ read_only: { ...on, env: "bad" } })).toContain("bad");
    expect(levelsProblem({ read_only: { ...off, env: "bad" } })).toBeNull();
    expect(plainQuotes("Google\u2019s \u201Cagent\u201D")).toBe(`Google's "agent"`);
  });

  it("填本地命令：名字和命令必填，写错的环境变量拦住，像密钥的只提醒；请求体合 schema", () => {
    const f = emptyLaunchForm();
    expect(hasBlockingProblem(launchFormProblems(f))).toBe(true);
    f.name = "我的 agent";
    expect(launchFormProblems(f).name).not.toBeNull();
    f.name = "我的-agent";
    f.command = "/usr/local/bin/my-agent";
    f.args = "--acp";
    f.env = "LOG=debug\nMY_TOKEN=abc";
    f.levels.read_only = { on: true, modeId: "plan", args: "--read-only", env: "" };
    f.levels.ask = { on: false, modeId: "x", args: "", env: "" };
    const p = launchFormProblems(f);
    expect(hasBlockingProblem(p)).toBe(false);
    expect(p.secretLike).toContain("MY_TOKEN");
    const body = localCreateBody(f);
    expect(body).toMatchObject({
      kind: "acp",
      source: "local",
      name: "我的-agent",
      launch: { command: "/usr/local/bin/my-agent", args: ["--acp"], env: { LOG: "debug", MY_TOKEN: "abc" }, levels: { read_only: { modeId: "plan", args: ["--read-only"], env: {} } } },
      modelApi: null,
    });
    expect(body.launch?.levels).not.toHaveProperty("ask");
    expect(() => CommandBody.parse({ type: "runtime.create", payload: body })).not.toThrow();
    f.env = "oops";
    expect(launchFormProblems(f).env).toContain("oops");
  });

  it("你加的条目的启动命令读进表单、再写回来不变（注册表编号和放进环境变量的密钥照旧）", () => {
    const launch = {
      command: "agent",
      args: ["a", "b"],
      env: { X: "1" },
      secretEnv: { KEY: "k" },
      registryId: "r",
      registryVersion: "1",
      levels: { workspace_write: { modeId: null, env: { M: "w" }, args: [] } },
    };
    expect(launchFromForm(launchFormFrom("n", launch), launch)).toEqual(launch);
  });
});

describe("缓存（runtime.updated、runtime.deleted）", () => {
  it("条目的快照改条目列表和 GET /system 的 runtimes；删掉的两处都拿掉", () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.runtimes(), { items: [codex, dsh], nextCursor: null });
    qc.setQueryData(qk.system(), system([codex, dsh]));
    const enabled = { ...dsh, enabled: true };
    applyCacheOps(qc, planCacheOps(stored({ type: "runtime.updated", payload: enabled })));
    expect(qc.getQueryData<{ items: AgentRuntime[] }>(qk.runtimes())?.items[1]?.enabled).toBe(true);
    expect(qc.getQueryData<SystemInfo>(qk.system())?.runtimes?.[1]?.enabled).toBe(true);
    const added = runtime();
    applyCacheOps(qc, planCacheOps(stored({ type: "runtime.updated", payload: added })));
    expect(qc.getQueryData<{ items: AgentRuntime[] }>(qk.runtimes())?.items.map((r) => r.id)).toEqual([CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, "rt_1"]);
    expect(qc.getQueryData<SystemInfo>(qk.system())?.runtimes).toHaveLength(3);
    applyCacheOps(qc, planCacheOps(stored({ type: "runtime.deleted", payload: { id: "rt_1" } })));
    expect(qc.getQueryData<{ items: AgentRuntime[] }>(qk.runtimes())?.items).toHaveLength(2);
    expect(qc.getQueryData<SystemInfo>(qk.system())?.runtimes?.map((r) => r.id)).toEqual([CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID]);
    // /system 别的部分不动
    expect(qc.getQueryData<SystemInfo>(qk.system())?.codex.version).toBe("0.169.0");
  });

  it("没读过的不建缓存；老后台的 /system 没有 runtimes 的不补", () => {
    const qc = new QueryClient();
    const old = { ...system([]), runtimes: undefined };
    qc.setQueryData(qk.system(), old);
    applyCacheOps(qc, planCacheOps(stored({ type: "runtime.updated", payload: dsh })));
    expect(qc.getQueryData(qk.runtimes())).toBeUndefined();
    expect(qc.getQueryData(qk.runtime(dsh.id))).toBeUndefined();
    expect(qc.getQueryData<SystemInfo>(qk.system())?.runtimes).toBeUndefined();
  });
});

describe("页面", () => {
  const reg = runtime({
    id: "rt_reg",
    name: "gemini-cli",
    source: "registry",
    launch: { ...runtime().launch!, command: "gemini-cli", registryId: "gemini-cli", registryVersion: "0.9.0" },
  });
  const local = runtime({
    id: "rt_local",
    name: "my-agent",
    machineId: null,
    remote: null,
    enabled: true,
    modelApi: { upstreamUrl: "https://x", secretName: "k", useProxy: false, tokenEnv: "T", baseUrlEnv: "U" },
    launch: { ...runtime().launch!, secretEnv: { T: "k" } },
    status: status({ state: "error", message: "协议版本不是 1", version: "2.0.0", versionMessage: "这个智能体没有在 OpenDots 里测试过" }),
  });

  /** 单独渲染一张卡片（可以先把档位、更多设置展开）。 */
  function card(rt: AgentRuntime, open: { levels?: boolean; config?: boolean } = {}, sys: Partial<SystemInfo> = {}) {
    const info = { ...system([rt]), ...sys };
    const env: RuntimeCardEnv = { system: info, settings: DEFAULT_SETTINGS, secretListId: "secrets" };
    return setup([rt], DEFAULT_SETTINGS, (qc) => qc.setQueryData(qk.system(), info))(createElement(RuntimeCard, { rt, env, open }));
  }

  it("每张卡片平时只有头一行、默认模型和两个折叠；按钮只在要你做点什么时露", () => {
    const out = setup([codex, claude, dsh, reg, local])(createElement(RuntimesSettings));
    for (const s of ["外部智能体", "默认外部智能体", "codex", "claude", "deepseek-harness", "gemini-cli", "my-agent"]) expect(out, s).toContain(s);
    // 标签最多一个：内置的和名字重复不标；你加的只标种类，来源收进更多设置
    expect(out.match(/class="tag">ACP 智能体</g)).toHaveLength(2);
    for (const s of ['class="tag">Codex<', 'class="tag">Claude Code<', 'class="tag">DeepSeek Harness<', ">本地命令<", 'class="tag">注册表<']) expect(out, s).not.toContain(s);
    for (const s of ["可用", "0.169.0", "已登录", "出错", "2.0.0", "这个智能体没有在 OpenDots 里测试过", "协议版本不是 1"]) expect(out, s).toContain(s);
    // 停用的三个（claude、dsh、刚添加的注册表条目）只写已停用
    expect(out.match(/已停用/g)).toHaveLength(3);
    expect(out).not.toContain("还没装 Claude Agent SDK");
    expect(out.match(/role="switch"[^>]*aria-label="启用 /g)).toHaveLength(5);
    // 默认模型只给启用着、检测出结果的（codex 和出错的 my-agent）
    expect(out.match(/aria-label="默认模型"/g)).toHaveLength(2);
    expect(out).toContain("gpt-5.1-codex-mini");
    // 出错的露"重新检测"，刚添加的注册表条目露"安装"；别的检测收在每张卡片的"…"里
    expect(out.match(/>重新检测</g)).toHaveLength(1);
    expect(out.match(/>安装</g)).toHaveLength(1);
    expect(out.match(/aria-label="更多操作：/g)).toHaveLength(5);
    expect(out).not.toContain("set-menu-slot");
    // 档位一行写在折叠开关上，约束强度展开才有
    expect(out).toContain("档位：只读、工作区可写、完全访问");
    expect(out).toContain("档位：只读、每步审批、工作区可写、完全访问");
    expect(out).toContain("档位：完全访问");
    expect(out).not.toContain("能拒绝读取");
    expect(out.match(/>更多设置</g)).toHaveLength(5);
    // 没有只读的一行，也没有保存按钮
    expect(out).not.toContain("没经 OpenDots");
    expect(out).not.toContain(">保存<");
    expect(out).toContain(">从注册表添加<");
    expect(out).toContain('href="#/settings/runtimes/registry"');
    expect(out).toContain('href="#/settings/runtimes/local"');
  });

  it("停用的条目：灰点已停用，不写可用、版本、已登录，没有默认模型一行", () => {
    const out = card({ ...codex, enabled: false });
    expect(out).toContain("已停用");
    for (const s of ["可用", "0.169.0", "已登录", "默认模型"]) expect(out, s).not.toContain(s);
    expect(out).toContain(">更多设置<");
  });

  it("模型接口：密钥和代理在更多设置里；启用着关了代理的，提醒写在卡片上（只一次）", () => {
    const d = card(dsh, { config: true });
    for (const s of ['value="deepseek"', "经本机代理", 'value="dsh"', "https://api.deepseek.com/anthropic", "放进环境变量的密钥"]) expect(d, s).toContain(s);
    expect(d).not.toContain('class="notice danger"');
    // 提醒只算卡片上的（确认框里的同一句不算）
    const warn = /class="notice danger">真密钥在这个智能体进程的环境变量里/g;
    expect(card(local).match(warn)).toHaveLength(1);
    expect(card(local)).toContain("T（密钥 k）");
    expect(card(local, { config: true }).match(warn)).toHaveLength(1);
    // 停用着的：卡片上不写，展开更多设置在代理开关下面写
    const offDsh = { ...dsh, modelApi: { ...dsh.modelApi!, useProxy: false } };
    expect(card(offDsh)).not.toContain('class="notice danger"');
    expect(card(offDsh, { config: true }).match(warn)).toHaveLength(1);
    // 没经 OpenDots 的：一个开关，没有只读的一行
    const none = card(runtime(), { config: true });
    expect(none).toContain("经 OpenDots 给它模型密钥");
    expect(none).toContain("本地命令");
    expect(none).not.toContain("没经 OpenDots");
    expect(none).not.toContain('class="notice danger"');
  });

  it("Claude 的认证：在更多设置里；订阅登录给登录命令和风险说明，要登录时登录命令露在卡片上", () => {
    const key = card(claude, { config: true });
    for (const s of ["认证", "API 密钥", "订阅登录", "模型密钥", "上游地址", "claude 程序"]) expect(key, s).toContain(s);
    // claude 程序为空时先用 SDK 自带的；Windows 上只认 claude.exe（RuntimeClaude.executable 的注释）
    expect(key).toContain("为空先用 SDK 自带的 claude，没有再在 PATH 里找。Windows 上只认 claude.exe，npm 装的 claude.cmd 起不了");
    expect(key).not.toContain("为空在 PATH 里找");
    expect(key).not.toContain("CLAUDE_CONFIG_DIR");
    const sub = { ...claude, modelApi: null, claude: { auth: "subscription" as const, configDir: "/d/claude/rt_claude/config", executable: null } };
    const out = card(sub, { config: true });
    expect(out).toContain("CLAUDE_CONFIG_DIR=/d/claude/rt_claude/config claude");
    expect(out).toContain("/login");
    expect(out).toContain("Anthropic 的条款要求");
    expect(out).toContain("Claude 挡不住读文件");
    expect(out).not.toContain("模型密钥");
    expect(card(sub)).not.toContain("CLAUDE_CONFIG_DIR");
    const needsLogin = { ...sub, enabled: true, status: status({ state: "needs_auth" }) };
    expect(card(needsLogin)).toContain("CLAUDE_CONFIG_DIR=/d/claude/rt_claude/config claude");
    expect(card(needsLogin, { config: true }).match(/CLAUDE_CONFIG_DIR=/g)).toHaveLength(1);
  });

  it("更多设置里没有保存、还原按钮（改了自己保存）；Windows 沙箱只在 Windows 上露", () => {
    for (const rt of [codex, claude, dsh, local, reg]) {
      const out = card(rt, { config: true });
      expect(out, rt.name).not.toContain(">保存<");
      expect(out, rt.name).not.toContain(">还原<");
    }
    const linux = card(codex, { config: true });
    for (const s of ["codex 程序", "CODEX_HOME"]) expect(linux, s).toContain(s);
    expect(linux).not.toContain("Windows");
    expect(linux).toContain("留空时在 PATH 中查找");
    const windows = card(codex, { config: true }, { platform: "win32" });
    expect(windows).toContain("Windows 沙箱");
    expect(windows).toContain("留空自动查找 PATH、独立版、npm 和桌面版");
  });

  it("档位展开：Claude 前三档共用的那句话只写一次，没有底色的框", () => {
    const out = card(claude, { levels: true });
    expect(out.match(/靠 Claude 自己的权限规则/g)).toHaveLength(1);
    expect(out).toContain("只读、每步审批、工作区可写：写的范围靠 Claude 自己的权限规则");
  });

  it("设置页：旧地址 #/settings/codex 也打开外部智能体；左边一项叫外部智能体，没有系统和 Codex", () => {
    for (const hash of ["#/settings/codex", "#/settings/runtimes"]) {
      const route = parseHash(hash);
      if (route.page !== "settings") throw new Error(hash);
      const out = setup([codex])(createElement(SettingsPage, { route }));
      expect(out).toContain('aria-current="page">外部智能体</a>');
      expect(out).not.toContain("系统和 Codex");
      expect(out).toContain("默认外部智能体");
      // 两个添加的抽屉浮在内容上面，不把主栏推开
      expect(out).toContain('class="rt-drawer-float"');
    }
    expect(runtimeDrawerItem("registry")).toBe("registry");
    expect(runtimeDrawerItem("x")).toBeNull();
  });

  it("从注册表添加：名字、说明、版本、发布方式；已经加过的标出来", () => {
    const entries: AcpRegistryEntry[] = [
      { id: "gemini-cli", name: "Gemini CLI", version: "0.9.0", description: "Google 的智能体", repository: null, website: null, authors: [], license: "Apache-2.0", licenseUrl: null, icon: null, distribution: { npx: { package: "g" } } },
      { id: "goose", name: "Goose", version: "1.2.0", description: "Block 的智能体", repository: null, website: null, authors: [], license: "MIT", licenseUrl: null, icon: null, distribution: { uvx: { package: "goose" } } },
    ];
    const out = setup([reg], DEFAULT_SETTINGS, (qc) => qc.setQueryData(qk.acpRegistry(), { items: entries, nextCursor: null }))(createElement(RegistryList));
    for (const s of ["Gemini CLI", "0.9.0", "Google 的智能体", "npx", "Goose", "uvx", "MIT", "搜索智能体"]) expect(out, s).toContain(s);
    expect(out.match(/>已添加</g)).toHaveLength(1);
    expect(out.match(/>添加</g)).toHaveLength(1);
  });

  it("填本地命令：名字、命令、参数、环境变量，按档位的设置收起来", () => {
    const out = setup([])(createElement(LocalRuntimeForm));
    for (const s of ["名字", "命令", "参数", "环境变量", "不要放密钥", "按档位的设置", ">添加<", ">取消<"]) expect(out, s).toContain(s);
  });

  it("常规：没有 Codex 一组了，最下面是系统信息和自检", () => {
    const out = setup([codex])(createElement(GeneralSettings));
    expect(out).not.toContain("codex 可执行文件");
    for (const s of ["系统", "数据目录", "/home/u/.local/share/opendots", "trigram 分词", "1 个在运行，上限 6"]) expect(out, s).toContain(s);
    // 自检通过的不画点（点只给状态），git 不重复写 git version
    expect(out).not.toContain('class="st st-');
    expect(gitVersion("git version 2.43.0")).toBe("2.43.0");
    expect(gitVersion(null)).toBeNull();
  });

  it("内置轻量助手（rt:builtin）：纯函数校验、沙箱联动档位与卡片渲染", () => {
    const builtinNoModel = runtime({
      id: BUILTIN_RUNTIME_ID,
      kind: "builtin",
      name: "轻量助手",
      source: "builtin",
      enabled: false,
      accountId: "acc:builtin",
      launch: null,
      modelApi: null,
      claude: null,
      builtin: { model: null, maxModelRequests: 60, maxDurationMin: 30 },
      status: status({ state: "unknown", probedAt: null, sandbox: { mode: "none", available: false, reason: "Windows 无系统沙箱" } }),
    });
    const builtinReady = runtime({
      ...builtinNoModel,
      enabled: true,
      builtin: {
        model: { provider: "openai", modelId: "gpt-4o-mini", reasoning: null, baseUrl: null, apiKeySecret: "openai_key", contextWindow: 128_000 },
        maxModelRequests: 40,
        maxDurationMin: 15,
      },
      status: status({ state: "ready", version: "0.0.1", models: ["gpt-4o-mini"], sandbox: { mode: "bwrap", available: true, reason: null } }),
    });

    expect(canInstall(builtinNoModel)).toBe(false);
    expect(showModelRow(builtinReady)).toBe(false);
    expect(needsSecret(builtinNoModel)).toBe(true);
    expect(needsSecret(builtinReady)).toBe(false);
    expect(knownSecretNames({ runtimes: [builtinReady] })).toEqual(["openai_key"]);

    // 沙箱状态驱动档位是否需要派活批准
    expect(levelRows(builtinNoModel).every((r) => r.approval)).toBe(true);
    const bwrapRows = levelRows(builtinReady);
    expect(bwrapRows.find((r) => r.level === "workspace_write")?.approval).toBe(false);
    expect(bwrapRows.find((r) => r.level === "full_access")?.approval).toBe(true);

    // 配置纯函数
    expect(builtinConfigOf(builtinNoModel)).toEqual({ model: null, maxModelRequests: 60, maxDurationMin: 30 });
    expect(builtinSandboxNotice(builtinNoModel)).toMatchObject({ available: false });
    expect(builtinSandboxNotice(builtinReady)).toMatchObject({ available: true });
    const windowsReady = runtime({ ...builtinReady, status: status({ sandbox: { mode: "windows_mxc", available: true, reason: null } }) });
    expect(builtinSandboxNotice(windowsReady)).toMatchObject({ available: true, text: expect.stringContaining("离线私有工作副本") });
    const windowsUnavailable = runtime({ ...builtinReady, status: status({ sandbox: { mode: "windows_mxc", available: false, reason: "fixture 缺少能力" } }) });
    expect(builtinSandboxNotice(windowsUnavailable)).toMatchObject({ available: false, text: expect.stringContaining("fixture 缺少能力") });
    expect(builtinSandboxNotice(windowsUnavailable).text).toContain("不会降级为无沙箱执行");
    expect(builtinPositiveIntProblem("0", 1, 500, "请求上限")).not.toBeNull();
    expect(builtinPositiveIntProblem("abc", 1, 500, "请求上限")).not.toBeNull();
    expect(builtinPositiveIntProblem("60", 1, 500, "请求上限")).toBeNull();
    expect(builtinPositiveIntProblem("", 1024, 1_000_000, "上下文窗口", true)).toBeNull();
    expect(builtinModelPatch(builtinConfigOf(builtinNoModel), { provider: "openai", modelId: "gpt-4o-mini" }).model).toMatchObject({
      provider: "openai",
      modelId: "gpt-4o-mini",
    });
    expect(builtinModelPatch(builtinConfigOf(builtinReady), { provider: "", modelId: "" }).model).toBeNull();

    // SSR 卡片渲染：未配置时展示定位提醒、无沙箱警告与模型输入框；已配置时展示沙箱标签、密钥与限额
    const htmlOff = card(builtinNoModel, { config: true });
    expect(htmlOff).toContain("不建议替代 Codex 或 Claude 从事正式开发");
    expect(htmlOff).toContain("当前无系统沙箱");
    expect(htmlOff).toContain("供应商");
    expect(htmlOff).toContain("模型编号");
    expect(htmlOff).toContain("单次派活最多模型请求");
    expect(htmlOff).toContain("单次派活最长时长（分钟）");

    const htmlReady = card(builtinReady, { config: true });
    expect(htmlReady).toContain("沙箱：bwrap");
    expect(htmlReady).toContain("系统沙箱已启用（bwrap）");
    expect(htmlReady).toContain("openai_key");
    expect(htmlReady).toContain("128000");
  });
});
