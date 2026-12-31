// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 外部智能体的纯函数（m4-spec 11.2 第一条）：状态怎么显示、档位和约束强度、能不能装、
// 注册表条目和本地命令怎么变成 runtime.create、多行文本和环境变量的读写、Claude 订阅登录的配置目录和登录命令。
import {
  LEVELS_STRICT_TO_WIDE,
  PRESET_LABEL,
  downgradeLevel,
  enforcement,
  enforcementText,
  isDeepseekHarness,
  needsSpawnApproval,
  runtimeKindLabel,
  supportedLevels,
} from "@opendots/contracts";
import type { AgentPreset, AgentRuntime, ModelRef, RuntimeBuiltin, RuntimeLaunch, RuntimeLevelLaunch } from "@opendots/contracts";
import type { InputOf } from "../../api/commands.ts";
import type { AcpRegistryEntry } from "../../api/runtimes.ts";
import type { DotKind } from "../../lib/status.ts";
import { rtText, runtimeSourceLabel, runtimeStateLabel } from "../../i18n/zh.ts";

// ---------- 状态 ----------

const STATE_DOT: Record<AgentRuntime["status"]["state"], DotKind> = {
  ready: "run",
  needs_auth: "wait",
  not_installed: "idle",
  error: "err",
  unknown: "idle",
};

/**
 * 状态点和字：可用绿、要登录琥珀、出错红、没装和未知灰；刚请它检测、结果还没回来的是"检测中"。
 * 停用的一律灰点"已停用"（绿色只给能用的；默认外部智能体的下拉里它也是"现在不可用"）。
 */
export function runtimeStateView(rt: Pick<AgentRuntime, "status" | "enabled">, probing: boolean): { kind: DotKind; label: string } {
  if (probing) return { kind: "todo", label: runtimeStateLabel.probing };
  if (!rt.enabled) return { kind: "idle", label: runtimeStateLabel.disabled };
  if (rt.status.diagnostic?.reason === "not_found") return { kind: "idle", label: "未找到程序" };
  return { kind: STATE_DOT[rt.status.state], label: runtimeStateLabel[rt.status.state] };
}

/** 卡片标题旁的种类标签：和名字重复的不标（codex、claude、deepseek-harness 这几个内置的），最多一个。 */
export function kindTag(rt: Pick<AgentRuntime, "id" | "kind" | "name">): string | null {
  const kind = runtimeKindLabel(rt);
  const words = (s: string) => s.toLowerCase().split(/[\s_-]+/).filter(Boolean);
  const k = words(kind);
  const n = words(rt.name);
  const prefix = (a: string[], b: string[]) => a.length <= b.length && a.every((w, i) => w === b[i]);
  return n.length > 0 && (prefix(n, k) || prefix(k, n)) ? null : kind;
}

/** 条目从哪来（ACP 条目"更多设置"里的一行）：注册表的带上编号和版本。 */
export function sourceText(rt: Pick<AgentRuntime, "source" | "launch">): string {
  if (rt.source !== "registry") return runtimeSourceLabel[rt.source];
  const id = [rt.launch?.registryId, rt.launch?.registryVersion].filter(Boolean).join(" ");
  return id ? `${runtimeSourceLabel.registry}（${id}）` : runtimeSourceLabel.registry;
}

/** 正在装（服务端排上安装时把 status.message 写成这句，装完换成结果）。 */
export const INSTALLING_MESSAGE = "正在安装……";

/** OpenDots 能装的：Claude 的 SDK、内置的 dsh、注册表来的包（m4-spec 4.7、5.2）。Codex 和本地命令不归它装。 */
export function canInstall(rt: Pick<AgentRuntime, "id" | "kind" | "launch">): boolean {
  return rt.kind === "claude" || isDeepseekHarness(rt) || !!rt.launch?.registryId;
}

/**
 * 卡片头上露出来的按钮（只在要你做点什么的时候）：
 * - 安装：注册表刚添加、还没检测过的（停用着也露，下一步就是装）；启用着、检测说没装、OpenDots 能装的；
 * - 检测：启用着、出错或要登录的，没装又不归 OpenDots 装的（你自己装好后再检测）。
 * 别的时候检测收在"…"菜单里。
 */
export function headerAction(rt: AgentRuntime): "install" | "probe" | null {
  // 服务器上的条目（m7-spec 8.1）：不在本机装，Claude 的 SDK 在机器页让服务器装；没装的只给检测
  if (rt.machineId) return rt.enabled && ["not_installed", "error", "needs_auth"].includes(rt.status.state) ? "probe" : null;
  const fresh = rt.source === "registry" && rt.status.state === "unknown" && rt.status.probedAt === null;
  if (fresh && canInstall(rt)) return "install";
  if (!rt.enabled) return null;
  switch (rt.status.state) {
    case "not_installed":
      return canInstall(rt) ? "install" : "probe";
    case "error":
    case "needs_auth":
      return "probe";
    default:
      return null;
  }
}

/** 检测按钮的字：检测过的"重新检测"，没检测过的"检测"。 */
export function probeLabel(rt: Pick<AgentRuntime, "status">): string {
  return rt.status.probedAt ? rtText.probe : rtText.probeFirst;
}

/** 默认模型一行：启用着、检测出了结果（可用、要登录、出错）才露；没装、没检测过的选了也没用。 */
export function showModelRow(rt: Pick<AgentRuntime, "enabled" | "status"> & Partial<Pick<AgentRuntime, "kind" | "machineId">>): boolean {
  // 服务器上的 Codex：默认模型照本机的在设置里（settings.codex，A1），在本机 Codex 的卡片上改，这里不另放一份
  if (rt.machineId && rt.kind === "codex") return false;
  // 内置轻量助手的模型直接在卡片“更多设置”的 builtin.model 里配置
  if (rt.kind === "builtin") return false;
  return rt.enabled && rt.status.state !== "unknown" && rt.status.state !== "not_installed";
}

/** 要选模型密钥（或轻量助手还没选模型），启用前要选好（m4-spec 9.2、D-356）。 */
export function needsSecret(rt: Pick<AgentRuntime, "kind" | "modelApi" | "claude"> & Partial<Pick<AgentRuntime, "machineId" | "builtin" | "antigravity">>): boolean {
  // 服务器上的条目没有密钥（m7-spec 8.1：登录由你在服务器上管）
  if (rt.kind === "codex" || rt.machineId) return false;
  if (rt.kind === "builtin") return !rt.builtin?.model?.provider.trim() || !rt.builtin?.model?.modelId.trim();
  if (rt.kind === "claude") return rt.claude?.auth !== "subscription" && !rt.modelApi?.secretName;
  if (rt.kind === "antigravity") return rt.antigravity?.auth === "api_key" && !rt.modelApi?.secretName;
  return !!rt.modelApi && !rt.modelApi.secretName;
}

/** 卡片上要你留意的一句（没装、要登录、出错时检测结果里的说明；Codex 没登录给登录的办法）。可用、未知、停用的不说。 */
export function attentionText(rt: AgentRuntime): string | null {
  const s = rt.status;
  if (!rt.enabled || s.state === "ready" || s.state === "unknown") return null;
  if (s.diagnostic) return [s.message, s.diagnostic.nextAction].filter(Boolean).join("；");
  if (rt.kind === "codex" && s.state === "needs_auth") return rtText.codexLogin;
  return s.message && s.message !== INSTALLING_MESSAGE ? s.message : null;
}

// ---------- 默认条目、模型 ----------

export interface Option {
  value: string;
  label: string;
}

/** 设置 agents.defaultRuntime 的下拉：启用、可用的条目；现在设的那个即使不可用也列出来（标上），免得下拉框显示错。 */
export function defaultRuntimeOptions(runtimes: readonly AgentRuntime[], current: string): Option[] {
  const out: Option[] = runtimes.filter((r) => r.enabled && r.status.state === "ready").map((r) => ({ value: r.id, label: r.name }));
  if (!out.some((o) => o.value === current)) {
    const cur = runtimes.find((r) => r.id === current);
    out.unshift({ value: current, label: rtText.unusable(cur?.name ?? current) });
  }
  return out;
}

/** 默认模型的下拉：第一项"用它自己的默认"（空串），然后是检测出的模型；现在设的不在列表里也列出来。 */
export function modelOptions(models: readonly string[], current: string | null): Option[] {
  const out: Option[] = [{ value: "", label: rtText.modelOwnDefault }, ...models.map((m) => ({ value: m, label: m }))];
  if (current && !models.includes(current)) out.push({ value: current, label: rtText.modelMissing(current) });
  return out;
}

// ---------- 档位和约束强度（m4-spec 3.2、3.4、3.5、3.7） ----------

export interface LevelRow {
  level: AgentPreset;
  label: string;
  supported: boolean;
  /** 一句话：支持的写约束强度（按联网开关关着算），不支持的写降成哪一档。 */
  text: string;
  /** 支持的这一档派活要不要你批准（联网开关关着时）。 */
  approval: boolean;
}

/** 档位展开后的样子：每档一行；几档的约束强度一样时，那几档只写"支持"（或"派活要你批准"），那句话在列表下面写一次。 */
export interface LevelView {
  rows: LevelRow[];
  shared: { labels: string; text: string }[];
}

export function levelView(rt: Pick<AgentRuntime, "id" | "kind" | "launch"> & { status?: Pick<AgentRuntime["status"], "sandbox"> }): LevelView {
  const rows = levelRows(rt);
  const count = new Map<string, number>();
  for (const r of rows) if (r.supported) count.set(r.text, (count.get(r.text) ?? 0) + 1);
  const sharedTexts = new Set([...count].filter(([, n]) => n > 1).map(([text]) => text));
  const shared = [...sharedTexts].map((text) => ({
    text,
    labels: rows
      .filter((r) => r.supported && r.text === text)
      .map((r) => r.label)
      .join("、"),
  }));
  return {
    rows: rows.map((r) =>
      r.supported && sharedTexts.has(r.text) ? { ...r, text: r.approval ? rtText.levelApproval : rtText.levelSupported, approval: false } : r,
    ),
    shared,
  };
}

/** 折叠开关上的一行：只写支持的档位（不支持的、降成哪一档，展开才看）。 */
export function supportedLevelsText(rt: Pick<AgentRuntime, "id" | "kind" | "launch"> & { status?: Pick<AgentRuntime["status"], "sandbox"> }): string {
  return supportedLevels(rt)
    .map((l) => PRESET_LABEL[l])
    .join("、");
}

export function levelRows(rt: Pick<AgentRuntime, "id" | "kind" | "launch"> & { status?: Pick<AgentRuntime["status"], "sandbox"> }): LevelRow[] {
  const supported = supportedLevels(rt);
  return LEVELS_STRICT_TO_WIDE.map((level) => {
    if (supported.includes(level)) {
      return {
        level,
        label: PRESET_LABEL[level],
        supported: true,
        text: enforcementText(rt, enforcement(rt, level, false)),
        approval: needsSpawnApproval(rt, level, false),
      };
    }
    const to = downgradeLevel(supported, level);
    return { level, label: PRESET_LABEL[level], supported: false, text: to ? rtText.levelDowngrade(PRESET_LABEL[to]) : rtText.levelUnsupported, approval: false };
  });
}

// ---------- 模型接口、密钥 ----------

export function secretNameOk(name: string): boolean {
  return /^[^\s/]{1,128}$/.test(name);
}

/**
 * 真密钥会进智能体进程的环境变量（m4-spec 9.2 末段）：关了代理；或者没经 OpenDots 的模型接口、又填了放进环境变量的密钥。
 * 经代理时放进环境变量的密钥用不上（后台只在没经代理时放，agents/supervisor.ts）。
 */
export function realKeyInEnv(rt: Pick<AgentRuntime, "kind" | "modelApi" | "launch" | "claude"> & Partial<Pick<AgentRuntime, "antigravity">>): boolean {
  if (rt.kind === "codex") return false;
  if (rt.kind === "claude" && rt.claude?.auth === "subscription") return false;
  if (rt.kind === "antigravity" && rt.antigravity?.auth !== "api_key") return false;
  if (rt.modelApi) return !rt.modelApi.useProxy;
  return Object.keys(rt.launch?.secretEnv ?? {}).length > 0;
}

/** 放进环境变量的密钥写成一句："DEEPSEEK_API_KEY（密钥 deepseek）、…"。 */
export function secretEnvText(secretEnv: Readonly<Record<string, string>>): string {
  return Object.entries(secretEnv)
    .map(([env, name]) => `${env}（密钥 ${name}）`)
    .join("、");
}

/**
 * 关代理时顺手把选好的密钥放进它认的环境变量（没经代理时，后台只按 launch.secretEnv 放密钥）：
 * 内置的 dsh 是 DEEPSEEK_API_KEY（m4-spec 9.2 第 2 条），其他 ACP 是条目上填的 tokenEnv。
 * 已经放了、没选密钥、不知道放进哪个变量的，返回 null（launch 不改）。
 */
export function proxyOffLaunch(rt: Pick<AgentRuntime, "id" | "kind" | "launch" | "modelApi">): { launch: RuntimeLaunch; env: string; secret: string } | null {
  if (rt.kind !== "acp" || !rt.launch || !rt.modelApi?.secretName) return null;
  const env = isDeepseekHarness(rt) ? "DEEPSEEK_API_KEY" : rt.modelApi.tokenEnv;
  if (!env || rt.launch.secretEnv[env]) return null;
  const secret = rt.modelApi.secretName;
  return { launch: { ...rt.launch, secretEnv: { ...rt.launch.secretEnv, [env]: secret } }, env, secret };
}

/** 服务端拒绝的说明（ApiRequestError 的 message）或者别的错误，写成一句。 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 密钥库里有哪些名字：没有列出名字的接口（D-72），只能收集各处引用过的名字给输入框做候选。
 */
export function knownSecretNames(sources: {
  providers?: readonly { apiKeySecret: string | null }[];
  dots?: readonly { model: { apiKeySecret?: string | null } | null }[];
  runtimes?: readonly (Pick<AgentRuntime, "modelApi" | "launch"> & Partial<Pick<AgentRuntime, "builtin">>)[];
  extra?: readonly (string | null | undefined)[];
}): string[] {
  const out = new Set<string>();
  const add = (n: string | null | undefined) => {
    if (n && secretNameOk(n)) out.add(n);
  };
  for (const p of sources.providers ?? []) add(p.apiKeySecret);
  for (const d of sources.dots ?? []) add(d.model?.apiKeySecret);
  for (const r of sources.runtimes ?? []) {
    add(r.modelApi?.secretName);
    add(r.builtin?.model?.apiKeySecret);
    for (const v of Object.values(r.launch?.secretEnv ?? {})) add(v);
  }
  for (const n of sources.extra ?? []) add(n);
  return [...out].sort();
}

// ---------- 内置轻量助手（D-356～D-363） ----------

export const DEFAULT_BUILTIN_CONFIG: RuntimeBuiltin = {
  model: null,
  maxModelRequests: 60,
  maxDurationMin: 30,
};

/** 取出轻量助手的完整配置（缺省补默认值）。 */
export function builtinConfigOf(rt: Pick<AgentRuntime, "builtin">): RuntimeBuiltin {
  return {
    model: rt.builtin?.model ?? null,
    maxModelRequests: rt.builtin?.maxModelRequests ?? DEFAULT_BUILTIN_CONFIG.maxModelRequests,
    maxDurationMin: rt.builtin?.maxDurationMin ?? DEFAULT_BUILTIN_CONFIG.maxDurationMin,
  };
}

/** 轻量助手的沙箱状态提醒文字。 */
export function builtinSandboxNotice(rt: Pick<AgentRuntime, "status">): { available: boolean; text: string } {
  const sb = rt.status.sandbox;
  if (sb?.available) {
    return { available: true, text: rtText.builtinSandboxReady(sb.mode) };
  }
  if (sb?.mode === "windows_mxc") {
    return { available: false, text: rtText.builtinWindowsSandboxMissing(sb.reason) };
  }
  return { available: false, text: rtText.builtinSandboxMissing(sb?.reason ?? null) };
}

/** 校验正整数输入（请求数上限、时长上限、可选上下文窗口）。 */
export function builtinPositiveIntProblem(raw: string, min: number, max: number, label: string, optional = false): string | null {
  const s = raw.trim();
  if (!s) return optional ? null : rtText.builtinPositiveInt(label, min, max);
  if (!/^\d+$/.test(s)) return rtText.builtinPositiveInt(label, min, max);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) return rtText.builtinPositiveInt(label, min, max);
  return null;
}

/** 合并修改轻量助手的模型配置：provider 或 modelId 为空时仅在两者都清空时置 null，否则返回校验后的配置。 */
export function builtinModelPatch(
  cur: RuntimeBuiltin,
  patch: Partial<{ provider: string; modelId: string; apiKeySecret: string | null; baseUrl: string | null; contextWindow: number | null }>,
): RuntimeBuiltin {
  const prev = cur.model;
  const provider = (patch.provider !== undefined ? patch.provider : prev?.provider ?? "").trim();
  const modelId = (patch.modelId !== undefined ? patch.modelId : prev?.modelId ?? "").trim();
  if (!provider && !modelId) {
    return { ...cur, model: null };
  }
  const model: ModelRef = {
    provider,
    modelId,
    reasoning: prev?.reasoning ?? null,
    baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : prev?.baseUrl ?? null,
    apiKeySecret: patch.apiKeySecret !== undefined ? patch.apiKeySecret : prev?.apiKeySecret ?? null,
    contextWindow: patch.contextWindow !== undefined ? patch.contextWindow : prev?.contextWindow ?? null,
  };
  return { ...cur, model };
}

// ---------- Claude 订阅登录（m4-spec 5.6） ----------

/** 条目自己的配置目录 <数据目录>/claude/<条目编号>/config。编号里的冒号这类不能进路径的字换成下划线。 */
export function claudeConfigDir(dataDir: string, platform: string, runtimeId: string): string {
  const sep = platform === "win32" ? "\\" : "/";
  const base = dataDir.replace(/[\\/]+$/, "");
  return [base, "claude", runtimeId.replace(/[^A-Za-z0-9._-]/g, "_"), "config"].join(sep);
}

function shQuote(s: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 你在自己的终端里跑的登录命令：CLAUDE_CONFIG_DIR=<目录> claude（Windows 是 PowerShell 的写法）。 */
export function claudeLoginCommand(configDir: string, platform: string, executable: string | null): string {
  const exe = executable?.trim() || "claude";
  if (platform === "win32") return `$env:CLAUDE_CONFIG_DIR="${configDir}"; & "${exe}"`;
  return `CLAUDE_CONFIG_DIR=${shQuote(configDir)} ${shQuote(exe)}`;
}

// ---------- 多行文本 ----------

/** 一行一个（参数）：去掉首尾空白，空行不要。 */
export function parseLines(text: string): string[] {
  return text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 一行一个 名字=值；写错的行放进 bad。 */
export function parseEnv(text: string): { env: Record<string, string>; bad: string[] } {
  const env: Record<string, string> = {};
  const bad: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf("=");
    const name = i > 0 ? line.slice(0, i).trim() : "";
    if (!ENV_NAME.test(name)) {
      bad.push(line);
      continue;
    }
    env[name] = line.slice(i + 1).trim();
  }
  return { env, bad };
}

export function envText(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

/** 放进环境变量的密钥：一行一个 环境变量名=密钥名；写错的行、不像密钥名的给一句。 */
export function secretEnvProblem(text: string): string | null {
  const { env, bad } = parseEnv(text);
  if (bad.length) return rtText.envBad(bad[0]!);
  const wrong = Object.values(env).find((n) => !secretNameOk(n));
  return wrong !== undefined ? rtText.secretBad : null;
}

/** 环境变量一栏的问题（写错的行）。 */
export function envProblem(text: string): string | null {
  const { bad } = parseEnv(text);
  return bad.length ? rtText.envBad(bad[0]!) : null;
}

/** 比较多行文字改没改：参数按一行一个、环境变量按 名字=值 规整以后比（写错的照原样）。 */
export const normalizeLines = (text: string): string => parseLines(text).join("\n");
export function normalizeEnv(text: string): string {
  const p = parseEnv(text);
  return p.bad.length ? text.trim() : envText(p.env);
}

/** 注册表里的英文说明常带弯引号（’），中文字体下排得很宽：换成直引号。 */
export function plainQuotes(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

/** 名字看着像放密钥的（KEY、TOKEN、SECRET、PASSWORD）：只提醒，不拦。 */
export function secretLikeEnvNames(env: Readonly<Record<string, string>>): string[] {
  return Object.keys(env).filter((k) => /KEY|TOKEN|SECRET|PASSW/i.test(k));
}

// ---------- 名字 ----------

export const RUNTIME_NAME_MAX = 40;
const RUNTIME_NAME_RE = /^[A-Za-z0-9\-\p{Script=Han}]+$/u;

/** 和核心的规则一样（handlers/runtime.ts）：不为空，字母、数字、-、中文，最多 40 个字。重名由服务端查。 */
export function runtimeNameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return rtText.needName;
  if (n.length > RUNTIME_NAME_MAX || !RUNTIME_NAME_RE.test(n)) return rtText.nameHint;
  return null;
}

/** 注册表条目的名字：从编号里取能用的字，和已有的重名就在后面加 -2、-3。 */
export function registryRuntimeName(entryId: string, taken: readonly string[]): string {
  let base = entryId.replace(/[^A-Za-z0-9\-\p{Script=Han}]+/gu, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "acp";
  base = base.slice(0, RUNTIME_NAME_MAX).replace(/-$/, "") || "acp";
  const lower = new Set(taken.map((n) => n.toLowerCase()));
  if (!lower.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) {
    const suffix = `-${i}`;
    const name = `${base.slice(0, RUNTIME_NAME_MAX - suffix.length).replace(/-$/, "")}${suffix}`;
    if (!lower.has(name.toLowerCase())) return name;
  }
}

// ---------- 注册表 ----------

/** 发布方式：npx、uvx、二进制（m4-spec 4.7）。 */
export function installMethods(entry: Pick<AcpRegistryEntry, "distribution">): string[] {
  const d = entry.distribution;
  const out: string[] = [];
  if (d.npx) out.push("npx");
  if (d.uvx) out.push("uvx");
  if (d.binary && Object.keys(d.binary).length) out.push(rtText.methodBinary);
  return out;
}

/**
 * 从注册表添加（runtime.create，来源 registry）。启动命令先占个位：装好后服务端换成装好的入口（m4-spec 4.7）；
 * 注册表编号、版本记下来，安装时按它们找包、锁版本。新建的一律停用。
 */
export function registryCreateBody(entry: Pick<AcpRegistryEntry, "id" | "version">, takenNames: readonly string[]): InputOf<"runtime.create"> {
  return {
    kind: "acp",
    source: "registry",
    name: registryRuntimeName(entry.id, takenNames),
    defaultModel: null,
    launch: { command: entry.id, args: [], env: {}, secretEnv: {}, registryId: entry.id, registryVersion: entry.version, levels: {} },
    modelApi: null,
    claude: null,
    antigravity: null,
  };
}

// ---------- 启动命令的表单（填本地命令；你加的 ACP 条目的"更多设置"） ----------

/** 能按档位填的三档（完全访问总是支持，不用填，m4-spec 3.7）。 */
export const FILLABLE_LEVELS: readonly AgentPreset[] = ["read_only", "ask", "workspace_write"];

export interface LevelForm {
  on: boolean;
  modeId: string;
  args: string;
  env: string;
}

export interface LaunchForm {
  name: string;
  command: string;
  args: string;
  env: string;
  levels: Record<string, LevelForm>;
}

const EMPTY_LEVEL: LevelForm = { on: false, modeId: "", args: "", env: "" };

export function emptyLaunchForm(): LaunchForm {
  return { name: "", command: "", args: "", env: "", levels: Object.fromEntries(FILLABLE_LEVELS.map((l) => [l, { ...EMPTY_LEVEL }])) };
}

export function launchFormFrom(name: string, launch: RuntimeLaunch | null): LaunchForm {
  const f = emptyLaunchForm();
  f.name = name;
  if (!launch) return f;
  f.command = launch.command;
  f.args = launch.args.join("\n");
  f.env = envText(launch.env);
  for (const l of FILLABLE_LEVELS) {
    const v = launch.levels[l];
    if (v) f.levels[l] = { on: true, modeId: v.modeId ?? "", args: v.args.join("\n"), env: envText(v.env) };
  }
  return f;
}

export interface LaunchFormProblems {
  name: string | null;
  command: string | null;
  /** 环境变量（含按档位的）里写错的行。 */
  env: string | null;
  /** 只提醒：看着像密钥的环境变量名。 */
  secretLike: string | null;
}

export function launchFormProblems(f: LaunchForm): LaunchFormProblems {
  const envs = [f.env, ...FILLABLE_LEVELS.filter((l) => f.levels[l]?.on).map((l) => f.levels[l]!.env)].map(parseEnv);
  const bad = envs.flatMap((e) => e.bad);
  const secretLike = envs.flatMap((e) => secretLikeEnvNames(e.env));
  return {
    name: runtimeNameProblem(f.name),
    command: f.command.trim() ? null : rtText.needCommand,
    env: bad.length ? rtText.envBad(bad[0]!) : null,
    secretLike: secretLike.length ? rtText.envSecretLike([...new Set(secretLike)].join("、")) : null,
  };
}

export function hasBlockingProblem(p: LaunchFormProblems): boolean {
  return !!(p.name || p.command || p.env);
}

/** 按档位的设置：表单 → launch.levels（只要勾上的）。 */
export function levelsFromForm(form: Readonly<Record<string, LevelForm>>): Partial<Record<AgentPreset, RuntimeLevelLaunch>> {
  const levels: Partial<Record<AgentPreset, RuntimeLevelLaunch>> = {};
  for (const l of FILLABLE_LEVELS) {
    const v = form[l];
    if (!v?.on) continue;
    levels[l] = { modeId: v.modeId.trim() || null, args: parseLines(v.args), env: parseEnv(v.env).env };
  }
  return levels;
}

/** 按档位的设置里写错的环境变量（勾上的那几档）。 */
export function levelsProblem(form: Readonly<Record<string, LevelForm>>): string | null {
  const bad = FILLABLE_LEVELS.filter((l) => form[l]?.on).flatMap((l) => parseEnv(form[l]!.env).bad);
  return bad.length ? rtText.envBad(bad[0]!) : null;
}

/** 表单 → launch。base 是原来的（注册表编号、版本、放进环境变量的密钥照旧）。 */
export function launchFromForm(f: LaunchForm, base: RuntimeLaunch | null): RuntimeLaunch {
  return {
    command: f.command.trim(),
    args: parseLines(f.args),
    env: parseEnv(f.env).env,
    secretEnv: base?.secretEnv ?? {},
    registryId: base?.registryId ?? null,
    registryVersion: base?.registryVersion ?? null,
    levels: levelsFromForm(f.levels),
  };
}

/** 填本地命令（runtime.create，来源 local）。不带模型接口：要的话添加后在"更多设置"里配。 */
export function localCreateBody(f: LaunchForm): InputOf<"runtime.create"> {
  return { kind: "acp", source: "local", name: f.name.trim(), defaultModel: null, launch: launchFromForm(f, null), modelApi: null, claude: null, antigravity: null };
}
