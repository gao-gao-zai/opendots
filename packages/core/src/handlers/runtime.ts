// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目（m4-spec 第 2、7 节、13.1）：新建、修改、删除、检测、安装、补齐内置条目、记下检测和安装的结果。
// 条目只有你能建、改、删、装（USER_ONLY_COMMANDS）；检测你和平台都能发；补齐和记结果是平台内部的。
import {
  BUILTIN_RUNTIME_IDS,
  CODEX_RUNTIME_ID,
  PRESET_LABEL,
  accountIdFor,
  antigravityCapabilities,
  supportedLevels,
  type AgentRuntime,
  type RuntimeAntigravity,
  type RuntimeClaude,
  type RuntimeLaunch,
  type RuntimeModelApi,
  type RuntimeStatus,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { clip, must, notify, reject } from "./helpers.ts";
import { RUNTIME_NAME_MAX, RUNTIME_NAME_RE, builtinRuntime, runtimeByName, unknownStatus } from "./runtime-records.ts";
import { missingRuntimeSecret, runtimeSecretNames } from "./vault.ts";

type H = Pick<
  HandlerMap,
  | "runtime.create"
  | "runtime.update"
  | "runtime.delete"
  | "runtime.probe"
  | "runtime.install"
  | "runtime.ensure_builtin"
  | "runtime.probe_result"
  | "runtime.install_result"
>;

/** Claude 用 API 密钥时的默认模型接口（interfaces.md 的内置条目）。 */
const ANTHROPIC_MODEL_API: RuntimeModelApi = { upstreamUrl: "https://api.anthropic.com", secretName: null, useProxy: true };
/** Antigravity 用 API 密钥时的默认 Gemini 模型接口。 */
const GEMINI_MODEL_API: RuntimeModelApi = { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: null, useProxy: true };

function isBuiltin(id: string): boolean {
  return BUILTIN_RUNTIME_IDS.includes(id);
}

/** 名字（m4-spec 2.2）：只能用字母、数字、-、中文，全局唯一（还没补齐的内置条目的名字也算占用）。 */
function checkName(d: Draft, raw: string, selfId: string | null): string {
  const name = raw.trim();
  if (!name) reject("bad_request", "名字不能为空");
  if (name.length > RUNTIME_NAME_MAX) reject("bad_request", `名字太长：最多 ${RUNTIME_NAME_MAX} 个字`);
  if (!RUNTIME_NAME_RE.test(name)) reject("bad_request", "名字只能用字母、数字、-、中文（Dot 在 agent_spawn 里按名字填）");
  const same = runtimeByName(d, name);
  if (same && same.id !== selfId) reject("conflict", `已经有叫「${name}」的外部智能体了`);
  return name;
}

/** 密钥名要在密钥库里（m4-spec 9.2）。 */
function checkSecret(d: Draft, name: string, what: string): void {
  if (!d.secretNames().includes(name)) reject("not_found", `${what}用的密钥 ${name} 不存在：先在设置里存好密钥`);
}

/**
 * 改配置不能去掉还有 Agent 在用的档位（m4-spec 3.2）：没归档的 Agent 用着某一档时，launch.levels 里不能删掉这一档，
 * 不然它们下次开会话才失败。改这一档的内容照常可以。
 */
function checkLevelsInUse(d: Draft, cur: AgentRuntime, next: AgentRuntime): void {
  const kept = supportedLevels(next);
  for (const level of supportedLevels(cur)) {
    if (kept.includes(level)) continue;
    const using = d.find("agents", { runtimeId: cur.id }).filter((a) => a.preset === level && a.status !== "archived").length;
    if (using > 0) {
      reject("invalid_state", `还有 ${using} 个没归档的 Agent 在用「${cur.name}」的"${PRESET_LABEL[level]}"，不能去掉这一档：先归档它们，或者只改这一档的内容`);
    }
  }
}

/**
 * 按种类核对一份完整的配置（建、改之后的样子都过一遍）：
 * - Codex 的配置在 settings.codex，条目上不能有启动命令、模型接口、Claude 设置（m4-spec 2.2）；
 * - Claude 要有 claude 设置，不能有启动命令；用 API 密钥的要有模型接口，订阅登录的没有（5.6）；
 * - ACP 要有启动命令，不能有 Claude 设置；经代理的通用 ACP 要说明令牌和接口地址放进哪个环境变量（9.2）。
 * 用到的密钥名都要在密钥库里。
 */
function checkConfig(d: Draft, rt: AgentRuntime): void {
  if (rt.machineId !== null || rt.source === "machine") return checkRemoteConfig(rt);
  if (rt.remote !== null) reject("bad_request", "只有服务器上的条目有 remote 设置");
  if (rt.kind !== "builtin" && rt.builtin !== null) reject("bad_request", "只有内置轻量助手条目有 builtin 设置");
  if (rt.kind !== "antigravity" && rt.antigravity !== null) reject("bad_request", "只有 Antigravity 条目有 antigravity 设置");
  if (rt.kind === "codex") {
    if (rt.launch || rt.modelApi || rt.claude) reject("bad_request", "Codex 的配置在设置里（settings.codex），条目上只能改名字和启用开关");
    if (rt.defaultModel !== null) reject("bad_request", "Codex 的默认模型在设置里（settings.codex）");
    return;
  }
  if (rt.kind === "builtin") {
    if (rt.launch || rt.modelApi || rt.claude) reject("bad_request", "内置轻量助手没有启动命令、模型接口或 Claude 设置，请在 builtin 里配置模型与限额");
    if (!rt.builtin) reject("bad_request", "内置轻量助手条目要有 builtin 设置");
    if (!Number.isInteger(rt.builtin.maxModelRequests) || rt.builtin.maxModelRequests < 1) reject("bad_request", "单次派活模型请求上限必须是正整数");
    if (!Number.isInteger(rt.builtin.maxDurationMin) || rt.builtin.maxDurationMin < 1) reject("bad_request", "单次派活最长时长（分钟）必须是正整数");
    if (rt.builtin.model) {
      if (!rt.builtin.model.provider.trim() || !rt.builtin.model.modelId.trim()) reject("bad_request", "轻量助手的模型要填提供方和模型名");
      if (rt.builtin.model.apiKeySecret !== null) checkSecret(d, rt.builtin.model.apiKeySecret, "轻量助手模型");
    }
    return;
  }
  if (rt.kind === "claude") {
    if (!rt.claude) reject("bad_request", "Claude 条目要选认证方式");
    if (rt.launch) reject("bad_request", "Claude 条目没有启动命令，要改 claude 程序的路径请用 claude.executable");
    if (rt.claude.auth === "subscription" && rt.modelApi) reject("bad_request", "订阅登录的 Claude 条目不用模型接口");
    if (rt.claude.auth === "api_key" && !rt.modelApi) reject("bad_request", "用 API 密钥的 Claude 条目要有模型接口");
  } else if (rt.kind === "antigravity") {
    if (rt.source !== "builtin" && rt.source !== "local") reject("bad_request", "Antigravity 只支持本机条目");
    if (!rt.antigravity) reject("bad_request", "Antigravity 条目要填设置");
    if (rt.launch || rt.claude) reject("bad_request", "Antigravity 条目不用启动命令或 Claude 设置");
    if (rt.antigravity.auth === "oauth" && rt.modelApi) reject("bad_request", "OAuth 登录的 Antigravity 条目不用模型接口");
    if (rt.antigravity.auth === "api_key" && !rt.modelApi) reject("bad_request", "用 API 密钥的 Antigravity 条目要有模型接口");
    if (rt.antigravity.auth === "api_key" && rt.modelApi?.useProxy !== true) reject("bad_request", "Antigravity API 密钥模式必须通过 OpenDots 本机代理");
  } else {
    if (!rt.launch || !rt.launch.command.trim()) reject("bad_request", "ACP 条目要填启动命令");
    if (rt.claude) reject("bad_request", "ACP 条目没有 Claude 设置");
    if (!isBuiltin(rt.id) && rt.modelApi?.useProxy && (!rt.modelApi.tokenEnv || !rt.modelApi.baseUrlEnv)) {
      reject("bad_request", "经本机代理时要填令牌和接口地址各放进哪个环境变量（tokenEnv、baseUrlEnv）");
    }
    for (const [env, secret] of Object.entries(rt.launch.secretEnv)) checkSecret(d, secret, `环境变量 ${env} `);
  }
  if (rt.modelApi) {
    if (!rt.modelApi.upstreamUrl.trim()) reject("bad_request", "模型接口要填上游地址");
    if (rt.modelApi.secretName !== null) checkSecret(d, rt.modelApi.secretName, "模型接口");
  }
}

/**
 * 服务器上的条目（m7-spec 8.1）：启动命令、模型接口、Claude 设置一律为 null（没有 API 密钥模式）；程序路径、配置目录在 remote 里。
 * Codex 的默认模型照本机的在设置里，条目上不能填；"读服务器上的用户设置"只有 Claude 有（8.2）。
 */
function checkRemoteConfig(rt: AgentRuntime): void {
  if (rt.source !== "machine" || rt.machineId === null) reject("bad_request", "服务器上的条目要由机器连上后自动建");
  if (rt.kind !== "codex" && rt.kind !== "claude") reject("bad_request", "服务器上只有 Codex、Claude 的条目");
  if (rt.launch || rt.modelApi || rt.claude || rt.builtin || rt.antigravity) reject("bad_request", "服务器上的条目没有启动命令、模型接口、Claude、builtin 或 Antigravity 设置：程序路径、配置目录在 remote 里改");
  if (!rt.remote) reject("bad_request", "服务器上的条目要有 remote 设置");
  if (rt.kind === "codex") {
    if (rt.defaultModel !== null) reject("bad_request", "Codex 的默认模型在设置里（settings.codex）");
    if (rt.remote.readUserSettings !== null) reject("bad_request", "\"读服务器上的用户设置\"只有 Claude 有");
  } else if (rt.remote.readUserSettings === null) {
    reject("bad_request", "服务器上的 Claude 条目要选读不读服务器上的用户设置");
  }
}

/** 启用前要选好密钥或模型（m4-spec 2.3，D-356）：有模型接口的条目没选密钥、轻量助手没配模型，启用了也派不出能干活的 Agent。 */
function checkEnable(rt: AgentRuntime): void {
  if (rt.modelApi && rt.modelApi.secretName === null) reject("invalid_state", `「${rt.name}」还没选密钥：先选好它用的密钥再启用`);
  if (rt.kind === "builtin" && !rt.builtin?.model) reject("invalid_state", `「${rt.name}」还没选模型：先选好它用的模型和密钥再启用`);
}

/** 检测（m4-spec 7.1）：同一个条目已经排着一个还没开始的，不再排。机器连上后自动建的远端条目也用（machine.facts）。 */
export function queueProbe(d: Draft, runtimeId: string): boolean {
  if (d.effects({ queueKey: `runtime:${runtimeId}`, type: ["runtime.probe"], status: ["pending"] }).length > 0) return false;
  d.effect({ type: "runtime.probe", payload: { runtimeId } });
  return true;
}

/** 状态里的支持档位跟着条目的配置算（m4-spec 3.4、3.7），和派活时用的是同一份。 */
function withLevels(rt: AgentRuntime): AgentRuntime {
  return { ...rt, status: { ...rt.status, supportedLevels: supportedLevels(rt) } };
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 没有引起变化、但命令要有一个事件（5.1）：记一条 timer.skipped。 */
function skip(d: Draft, commandType: string, objectId: string, reason: string): void {
  d.emit({ type: "timer.skipped", payload: { commandType, objectId, reason } });
}

/**
 * 版本提示（m4-spec 7.2）：同一个条目、同一个版本只发一条 driver_version 通知（通知编号按条目和版本拼）。
 * "没有在 OpenDots 里测试过"这类不带版本的提示，同一个条目只提示一次。Codex 另认以前按标题去重时发过的"Codex 版本 X"。
 * system.status（Codex 的老探测）和 runtime.probe_result 共用。
 */
export function driverVersionNotice(d: Draft, x: { runtimeId: string; title: string; version: string; message: string }): void {
  const prefix = `ntf:driver_version:${x.runtimeId}:`;
  const id = `${prefix}${x.version.replace(/\s+/g, "_")}`;
  if (d.get("notifications", id)) return;
  const earlier = d.find("notifications", { kind: "driver_version" }).filter((n) => n.id.startsWith(prefix) || (x.runtimeId === CODEX_RUNTIME_ID && n.title === x.title));
  if (x.runtimeId === CODEX_RUNTIME_ID && earlier.some((n) => n.title === x.title)) return;
  if (x.message.includes("没有在 OpenDots 里测试过") && earlier.some((n) => n.body === x.message)) return;
  notify(d, "driver_version", x.title, x.message, { id });
}

/**
 * Codex 条目的 dotToolCheck（m5-spec 3.1、3.3：版本变了才重跑）。探测结果自己带了的（服务跑完核对提交的）用它的；
 * 没带的（平常的探测）：这次是 ready、版本和存着的结论一样，留着存着的；版本变了、没探测出版本、不是 ready（没装、没登录、
 * 探测本身出错）的清掉，下一次 ready 的探测以后服务重跑（server 的 dot/codex-brain.ts）。
 * 配置指纹、模型对不对不在这里看：开线程、恢复之前驱动再要一次（ensureToolCheck）。
 */
function carryDotToolCheck(prev: RuntimeStatus, next: RuntimeStatus): RuntimeStatus {
  if (next.dotToolCheck !== undefined) return next;
  const kept = prev.dotToolCheck ?? null;
  if (kept && next.state === "ready" && next.version !== null && kept.version === next.version) return { ...next, dotToolCheck: kept };
  return next;
}

/** 版本提示的标题。Codex 的照以前写"Codex 版本 X"。 */
function versionTitle(rt: AgentRuntime, version: string): string {
  return rt.id === CODEX_RUNTIME_ID ? `Codex 版本 ${version}` : `${rt.name} 版本 ${version}`;
}

/** 合并安装结果给的启动命令（m4-spec 4.7）：换命令；给了参数、注册表版本的才换；环境变量叠上去；按档位的设置不动。 */
function mergeLaunch(cur: RuntimeLaunch | null, next: RuntimeLaunch): RuntimeLaunch {
  if (!cur) return next;
  return {
    ...cur,
    command: next.command,
    args: next.args.length > 0 ? next.args : cur.args,
    env: { ...cur.env, ...next.env },
    registryId: next.registryId ?? cur.registryId,
    registryVersion: next.registryVersion ?? cur.registryVersion,
  };
}

export const runtimeHandlers: H = {
  /**
   * 你加的条目（m4-spec 2.3）：只能建 registry、local 来源的（内置的由 ensure_builtin 补），名字唯一。
   * 新建的默认停用：启用（runtime.update）时检测。账号由 accountIdFor 算。
   */
  "runtime.create"(d, cmd) {
    const p = cmd.body.payload;
    const name = checkName(d, p.name, null);
    const id = d.newId("runtime");
    let claude: RuntimeClaude | null = p.claude;
    let antigravity: RuntimeAntigravity | null = p.antigravity ?? null;
    let modelApi: RuntimeModelApi | null = p.modelApi;
    if (p.kind === "claude") {
      claude ??= { auth: "api_key", configDir: null, executable: null };
      if (claude.auth === "api_key") modelApi ??= { ...ANTHROPIC_MODEL_API };
    } else if (p.kind === "antigravity") {
      antigravity ??= { auth: "oauth", executable: null, configDir: null, sandbox: true };
      if (antigravity.auth === "api_key") modelApi ??= { ...GEMINI_MODEL_API };
    }
    const base = {
      id,
      kind: p.kind,
      name,
      source: p.source,
      enabled: false,
      accountId: accountIdFor(id),
      defaultModel: p.defaultModel,
      launch: p.launch,
      modelApi,
      claude,
      builtin: null,
      antigravity,
      // 你建的条目一律是本机的；远端条目由机器连上后自动建（m7-spec 8.1）。
      machineId: null,
      remote: null,
      createdAt: d.now,
      updatedAt: d.now,
      // 单价（m5-spec 6.1）：填了才带上。
      ...(p.price ? { price: p.price } : {}),
    };
    const rt: AgentRuntime = { ...base, status: unknownStatus(base) };
    checkConfig(d, rt);
    d.put("agentRuntimes", rt);
    d.result = { runtimeId: id };
  },

  /**
   * 改条目（m4-spec 13.1）。不给的字段不改。改了启用开关（打开）、启动命令、认证、模型接口的，附带重新检测（7.1）。
   * 改 Claude 认证方式时，有未归档的 Agent 用这个条目就拒绝：它决定 Agent 的配置目录（5.3）。
   */
  "runtime.update"(d, cmd) {
    const p = cmd.body.payload;
    const cur = must(d, "agentRuntimes", p.runtimeId, "外部智能体");
    const next: AgentRuntime = { ...cur };
    const remote = cur.source === "machine" || cur.machineId !== null;
    // 服务器上的条目（m7-spec 8.1）：名字跟着机器名（登记后不能改，D-347），只能改启用开关、单价和 remote 设置
    if (remote && p.name !== undefined && p.name.trim() !== cur.name) reject("bad_request", "服务器上的条目名字跟着机器名，不能改");
    if (!remote && p.remote !== undefined) reject("bad_request", "只有服务器上的条目有 remote 设置");
    if (p.name !== undefined && !remote) next.name = checkName(d, p.name, cur.id);
    if (p.remote !== undefined) next.remote = p.remote;
    if (p.enabled !== undefined) next.enabled = p.enabled;
    if (p.defaultModel !== undefined) next.defaultModel = p.defaultModel;
    if (p.launch !== undefined) next.launch = p.launch;
    if (p.modelApi !== undefined) next.modelApi = p.modelApi;
    if (p.claude !== undefined) next.claude = p.claude;
    if (p.builtin !== undefined) next.builtin = p.builtin;
    if (p.antigravity !== undefined) next.antigravity = p.antigravity;
    // 单价（m5-spec 6.1）：null 清掉，回到按目录查。不算配置改动，不重新检测。
    if (p.price !== undefined) next.price = p.price;
    if (cur.kind === "claude" && next.claude && cur.claude && next.claude.auth !== cur.claude.auth) {
      const using = d.find("agents", { runtimeId: cur.id }).filter((a) => a.status !== "archived");
      if (using.length > 0) {
        reject("invalid_state", `还有 ${using.length} 个没归档的 Agent 在用「${cur.name}」，不能改认证方式：它决定 Agent 的配置目录。先归档它们`);
      }
      // 换成订阅登录就不用模型接口；换回 API 密钥、又没给模型接口的，用默认的 Anthropic 接口。
      if (p.modelApi === undefined) next.modelApi = next.claude.auth === "subscription" ? null : (cur.modelApi ?? { ...ANTHROPIC_MODEL_API });
    }
    if (cur.kind === "antigravity" && next.antigravity && cur.antigravity && next.antigravity.auth !== cur.antigravity.auth) {
      const using = d.find("agents", { runtimeId: cur.id }).filter((a) => a.status !== "archived");
      if (using.length > 0) {
        reject("invalid_state", `还有 ${using.length} 个没归档的 Agent 在用「${cur.name}」，不能改认证方式。先归档它们`);
      }
      if (p.modelApi === undefined) next.modelApi = next.antigravity.auth === "oauth" ? null : (cur.modelApi ?? { ...GEMINI_MODEL_API });
    }
    checkConfig(d, next);
    if (next.enabled) checkEnable(next);
    checkLevelsInUse(d, cur, next);
    const configChanged =
      !same(cur.launch, next.launch) ||
      !same(cur.modelApi, next.modelApi) ||
      !same(cur.claude, next.claude) ||
      !same(cur.builtin, next.builtin) ||
      !same(cur.antigravity, next.antigravity) ||
      !same(cur.remote, next.remote);
    const enabledNow = next.enabled && !cur.enabled;
    const status = next.kind === "antigravity" && configChanged ? unknownStatus(next) : next.status;
    const saved = d.put("agentRuntimes", withLevels({ ...next, status, updatedAt: d.now }));
    const probing = configChanged || enabledNow ? queueProbe(d, saved.id) : false;
    d.result = { runtimeId: saved.id, probing };
  },

  /** 删条目（m4-spec 2.3）：内置的不能删；有任何 Agent 用它就拒绝，已归档的也算（重新打开后要找得到条目）。 */
  "runtime.delete"(d, cmd) {
    const rt = must(d, "agentRuntimes", cmd.body.payload.runtimeId, "外部智能体");
    if (isBuiltin(rt.id)) reject("forbidden", "内置的外部智能体不能删，只能停用");
    if (rt.source === "machine" || rt.machineId !== null) reject("forbidden", `「${rt.name}」是服务器上的条目，删服务器时一起删；只能停用`);
    const using = d.count("agents", { runtimeId: rt.id });
    if (using > 0) reject("invalid_state", `还有 ${using} 个 Agent 用「${rt.name}」（已归档的也算，它们能重新打开）：只能停用，不能删`);
    if (d.settings().agents.defaultRuntime === rt.id) reject("invalid_state", `「${rt.name}」是设置里的默认外部智能体：先在设置里换一个`);
    d.emit({ type: "runtime.deleted", payload: { id: rt.id } });
    d.result = { runtimeId: rt.id };
  },

  /** 重新检测（m4-spec 7.1）：效果执行器做，结果走 runtime.probe_result。同一个条目已经排着的不重复排。 */
  "runtime.probe"(d, cmd) {
    const rt = d.get("agentRuntimes", cmd.body.payload.runtimeId) ?? builtinRuntime(cmd.body.payload.runtimeId, d.now);
    if (!rt) reject("not_found", `外部智能体 ${cmd.body.payload.runtimeId} 不存在`);
    const queued = queueProbe(d, rt.id);
    skip(d, "runtime.probe", rt.id, queued ? "已经排上检测" : "已经有一个检测排着");
    d.result = { runtimeId: rt.id, queued };
  },

  /**
   * 安装（m4-spec 4.7、5.2）：你点按钮才装（第 15 节第 11 条），效果执行器跑，结果走 runtime.install_result，接着检测。
   * Codex 不归平台装。同一个条目正在装的，不再装一次。
   */
  "runtime.install"(d, cmd) {
    const p = cmd.body.payload;
    const rt = must(d, "agentRuntimes", p.runtimeId, "外部智能体");
    if (rt.kind === "codex") reject("bad_request", "Codex 请自己安装，平台不装");
    if (rt.kind === "builtin") reject("bad_request", "内置轻量助手随 OpenDots 自带，不用安装");
    if (rt.kind === "antigravity") reject("bad_request", "Antigravity CLI 请使用官方安装脚本安装，平台不代装");
    // 服务器上的 Claude SDK 由机器页的"让服务器装 SDK"装（machine.install_claude_sdk，m7-spec 8.2），不在本机装
    if (rt.machineId !== null) reject("bad_request", `「${rt.name}」在服务器上：SDK 请在机器页让服务器装`);
    if (d.effects({ queueKey: `runtime:${rt.id}`, type: ["runtime.install"], status: ["pending", "running"] }).length > 0) {
      reject("conflict", `「${rt.name}」正在安装`);
    }
    d.effect({ type: "runtime.install", payload: { runtimeId: rt.id, confirmNoChecksum: p.confirmNoChecksum } });
    d.put("agentRuntimes", { ...rt, status: { ...rt.status, message: "正在安装……" }, updatedAt: d.now });
    d.result = { runtimeId: rt.id };
  },

  /** 平台启动时补齐内置条目，已经有的不动（m4-spec 13.1）。 */
  "runtime.ensure_builtin"(d) {
    const created: string[] = [];
    for (const id of BUILTIN_RUNTIME_IDS) {
      if (d.get("agentRuntimes", id)) continue;
      d.put("agentRuntimes", builtinRuntime(id, d.now)!);
      created.push(id);
    }
    if (created.length === 0) skip(d, "runtime.ensure_builtin", "runtimes", "内置条目都在");
    d.result = { created };
  },

  /**
   * 检测结果（m4-spec 第 7 节）。条目已经删了的只记一笔。支持的档位照条目的配置算。
   * reason=upstream_auth：代理记下了上游的 401、403（9.2 第 7 条），用密钥的条目标为 needs_auth，别的照旧。
   * 版本提示按条目和版本去重（7.2）。Codex 的 dotToolCheck 版本没变就留着（carryDotToolCheck）。
   */
  "runtime.probe_result"(d, cmd) {
    const p = cmd.body.payload;
    const rt = d.get("agentRuntimes", p.runtimeId);
    if (!rt) return skip(d, "runtime.probe_result", p.runtimeId, "外部智能体已经删了");
    let status: RuntimeStatus;
    if (p.reason === "upstream_auth") {
      const hasSecret = runtimeSecretNames(rt).length > 0;
      if (!hasSecret) return skip(d, "runtime.probe_result", rt.id, "这个条目不用密钥");
      status = { ...rt.status, state: "needs_auth", message: p.status.message ?? "上游模型接口拒绝了密钥（401 或 403）：请检查这个条目用的密钥" };
    } else {
      status = { ...p.status, probedAt: d.now };
      if (rt.kind === "antigravity" && status.capabilities) {
        status.capabilities = { ...status.capabilities, execution: antigravityCapabilities().execution };
      }
      // 检测不调模型、看不出密钥（m4-spec 5.6）：条目要用的密钥密钥库里没有时（比如忘了口令重置后，m5-spec 9.11），不报 ready
      const missing = status.state === "ready" ? missingRuntimeSecret(rt, d.secretNames()) : null;
      if (missing) status = { ...status, state: "needs_auth", message: `密钥库里没有密钥「${missing}」：录入后重新检测` };
      status = carryDotToolCheck(rt.status, status);
    }
    d.put("agentRuntimes", withLevels({ ...rt, status, updatedAt: d.now }));
    if (p.reason === "probe" && status.version && status.versionMessage) {
      driverVersionNotice(d, { runtimeId: rt.id, title: versionTitle(rt, status.version), version: status.version, message: status.versionMessage });
    }
    d.result = { runtimeId: rt.id, state: status.state };
  },

  /**
   * 安装结果（m4-spec 4.7、5.2）。成功并且给了启动命令的，换成装好的入口（ACP）。原文记在状态的说明里，网页显示。
   * 接着的检测由执行器排（effects 里 runtime.install 之后），这里不再排一次。
   */
  "runtime.install_result"(d, cmd) {
    const p = cmd.body.payload;
    const rt = d.get("agentRuntimes", p.runtimeId);
    if (!rt) return skip(d, "runtime.install_result", p.runtimeId, "外部智能体已经删了");
    const message = p.ok ? (p.message ? clip(p.message, 2000) : "安装好了") : `安装失败：${clip(p.message ?? "原因未知", 2000)}`;
    const launch = p.ok && p.launch && rt.kind === "acp" ? mergeLaunch(rt.launch, p.launch) : rt.launch;
    d.put("agentRuntimes", withLevels({ ...rt, launch, status: { ...rt.status, message }, updatedAt: d.now }));
    d.result = { runtimeId: rt.id, ok: p.ok };
  },
};

/**
 * runtime.probe、runtime.install 动作本身失败（执行器没能提交结果命令，m4-spec 7.1）：检测失败的标为 error，
 * 安装失败的把原因记在说明里。成功的结果由执行器另提交 runtime.probe_result、runtime.install_result。
 */
export function runtimeEffectFailed(d: Draft, kind: "probe" | "install", runtimeId: string, why: string): void {
  const rt = d.get("agentRuntimes", runtimeId);
  if (!rt) return;
  const status: RuntimeStatus =
    kind === "probe" ? { ...rt.status, state: "error", message: `检测失败：${clip(why, 2000)}`, probedAt: d.now } : { ...rt.status, message: `安装失败：${clip(why, 2000)}` };
  d.put("agentRuntimes", { ...rt, status, updatedAt: d.now });
}
