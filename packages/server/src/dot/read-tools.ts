// SPDX-License-Identifier: GPL-3.0-or-later
import { legacyView } from "@opendots/core";
// 查询类工具（m1-spec 3.5、m2-spec 3.2）：capabilities、agent_list、agent_read、work_order_read、workspace_read，
// 里程碑 2 加上总 Dot 的 work_order_list、dot_list、dot_status，和两种 Dot 都有的 info_read；
// 里程碑 3 加上两种 Dot 都有的 memory_view、memory_search（只看自己的），和总 Dot 的 dot_memory_index（m3-spec 5.2、5.4）。
// 只读读模型。按调用方的身份决定能看多少（m2-spec 3.2"平台怎么强制"第 3 层）：专业 Dot 只看自己的 Agent 和任务单，
// 总 Dot 看全部、只读（D-146）。Agent 写的内容、外部内容、别的 Dot 写的成段文字用信封包起来，标原来的来源
// （m1-spec 3.3、m2-spec 3.5"来源标注"）；不返回源码（D-99、D-107、D-147）。
import { Buffer } from "node:buffer";
import {
  AGENT_HOLDS_SLOT,
  AGENT_NOT_ARCHIVED,
  DOT_WORK_MIN_TOOLSET,
  DEFAULT_DOC_RULES,
  INFO_TASK_ACTIVE,
  INFO_TASK_TERMINAL,
  PRESET_LABEL,
  RUNTIME_SELECT_MIN_TOOLSET,
  WORK_ORDER_OPEN,
  WORK_ORDER_TERMINAL,
  enforcement,
  enforcementText,
  levelsText,
  needsSpawnApproval,
  runtimeKindLabel,
  spawnApprovalReason,
  supportedLevels,
  type Agent,
  type AgentRuntime,
  type AgentStatus,
  type DeliverySource,
  type Dot,
  type DotMail,
  type DotRole,
  type DotToolParams,
  type InfoTask,
  type Item,
  type Memory,
  type MemoryOrigin,
  type Project,
  type WorkOrder,
  type Workspace,
} from "@opendots/contracts";
import {
  allRuntimes,
  buildMemoryIndex,
  escapeEnvelope,
  fallbackCapabilities,
  formatInfoResult,
  formatMemoryLine,
  isUntrackedAgent,
  renderItem,
  sortAndLimit,
  unusableReason,
  wrapToolContent,
  type Where,
} from "@opendots/core";
import type { ReadStore } from "../types.ts";
import type { DocDiffPage } from "./deps.ts";
import { pageOf } from "../info/files.ts";
import { infoResultStoreMax } from "../info/result.ts";
import { localTimeWithOffset } from "./batch.ts";
import { isDocPath, sourceFilesRead } from "./glob.ts";
import { isDotTool, isMutatingTool, parseToolParams } from "./tools.ts";
import { runPlatformReadTool } from "./platform-tools.ts";

/** 每页最多约 3 万字（3.5）。 */
export const PAGE_CHARS = 30_000;
/** 列表最多列多少行，其余的提示用参数筛选。 */
export const LIST_MAX = 200;
/** 能接总 Dot 的任务单和 Dot 之间消息的最低工具集版本（m2-spec 3.6 第 3 条、m3-spec 5.1）。 */
const MIN_TOOLSET_FOR_DOT_WORK = DOT_WORK_MIN_TOOLSET;
/** 引用链最多 3 层（m2-spec 2.4）：专业 Dot 沿 basedOnWorkOrderId 最多往上看这么多层（第 12 节第 28 题）。 */
export const BASED_ON_MAX_DEPTH = 3;
/** 在跑的 Agent（和 core 的 AGENT_RUNNING 一样，m2-spec 2.2）。 */
const AGENT_RUNNING: readonly AgentStatus[] = ["starting", "running", "finishing"];
/** 旧会话的说明（m2-spec 3.6 第 3 条）。 */
const LEGACY_SESSION_TEXT = "会话是旧版：收不了任务单和 Dot 之间的消息，要请用户先给它新开会话";

export interface ReadToolContext {
  store: ReadStore;
  dot: Dot;
  /** 调用方的身份（m2-spec 3.2 第 3 层）：查询工具按它决定能看多少。由 DotRuntime 从 dot.role 填。 */
  role: DotRole;
  nonce: string;
  nowMs: number;
  /** 调用凭据/运行时绑定的会话；技能从它的快照读取，不能借当前 Dot 偷换版本。 */
  sessionId?: string;
  workspaceRead(ws: Workspace, params: DotToolParams<"specialist", "workspace_read">): Promise<string>;
  /** offset 是码点偏移（cursor 里存的就是它），一次回一页（m7-spec 7.6）。 */
  docDiff(agent: Agent, path: string, offset: number): Promise<DocDiffPage>;
  readTextFile(path: string): Promise<string>;
  /**
   * info_read 用：信息搜集结果的全文（运行器写的 `<dataDir>/info/<id>/result.md`，m2-spec 4.5）。
   * 没有文件返回 null；没给这个函数（没接数据目录）时只能读截过的 InfoTask.result。
   */
  readInfoResult?(infoTaskId: string): Promise<string | null>;
}

// ---------- 分页游标：对模型是不透明的字符串 ----------

interface Cursor {
  /** 哪一种读取，换了参数的游标不能用。 */
  k: string;
  /** 下一页从哪里开始：条目序号或字符偏移。 */
  o: number;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

function decodeCursor(raw: string | undefined, kind: string): number | null {
  if (raw === undefined || raw === "") return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<Cursor>;
    if (c.k === kind && typeof c.o === "number" && Number.isInteger(c.o)) return c.o;
  } catch {
    // 落到下面统一报错
  }
  throw new Error("分页游标无效：请用上一页返回的 cursor，且其他参数保持不变");
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…（已截断，共 ${text.length} 字）`;
}

function oneLine(text: string, max: number): string {
  return clip(text.replace(/\s+/g, " ").trim(), max);
}

/** 别人写的短文字（标题、名字、职责）放进平台写的列表：压成一行、截断、转义信封标记。 */
function short(text: string, max = 120): string {
  return escapeEnvelope(oneLine(text, max));
}

/** 第一行非空的文字（职责说明的第一行，m2-spec 3.2 的 dot_list）。 */
function firstLine(text: string, max = 120): string {
  return short(text.split("\n").find((l) => l.trim() !== "") ?? "", max);
}

function pageFooter(kind: string, next: number | null): string {
  return next === null ? "（已经是最后一页）" : `（还有更多，下一页请带 cursor="${encodeCursor({ k: kind, o: next })}"）`;
}

function pageText(text: string, offset: number): { body: string; next: number | null } {
  const end = Math.min(text.length, offset + PAGE_CHARS);
  return { body: text.slice(offset, end), next: end < text.length ? end : null };
}

// ---------- 分段输出：平台写的照原样放，别人写的包进信封（m2-spec 3.5"来源标注"） ----------

type ItemSource = Exclude<DeliverySource, "user" | "platform">;

/** 一段输出。没有 item 的是平台写的、或者读的人自己写的；有 item 的包进信封，标原来的来源。 */
interface Seg {
  text: string;
  item?: { source: ItemSource; kind: string; attrs: Record<string, string> };
}

function sameItem(a: Seg["item"], b: Seg["item"]): boolean {
  if (!a || !b) return a === b;
  return a.source === b.source && a.kind === b.kind && JSON.stringify(a.attrs) === JSON.stringify(b.attrs);
}

/**
 * 按作者追加几行。author 是写这些字的 Dot，平台写的为 null：读的人自己写的照原样放，
 * 别的 Dot 写的包成 source=dot（attrs 带 from_dot）。和前一段来源相同的并进前一段。
 */
function addLines(ctx: ReadToolContext, segs: Seg[], author: string | null, kind: string, attrs: Record<string, string>, lines: string[]): void {
  if (lines.length === 0) return;
  const item: Seg["item"] = author === null || author === ctx.dot.id ? undefined : { source: "dot", kind, attrs: { ...attrs, from_dot: author } };
  const last = segs[segs.length - 1];
  if (last && sameItem(last.item, item)) {
    last.text = `${last.text}\n${lines.join("\n")}`;
    return;
  }
  segs.push(item ? { text: lines.join("\n"), item } : { text: lines.join("\n") });
}

/**
 * 信封外面的段（平台写的、读的人自己写的）也转义信封标记，和状态板的写法一样（m2-spec 3.3）：
 * 自己写进任务单的文字可能是从别处抄来的，原样放出来就成了一个带真 nonce 的信封（比如伪造的 source=user）。
 */
function renderSeg(nonce: string, s: Seg, text: string): string {
  return s.item ? `${renderItem(nonce, s.item.source, s.item.kind, s.item.attrs, text)}\n<<od:${nonce}:end>>` : escapeEnvelope(text);
}

/** 按字数分页（每页约 3 万字），页码从 1 开始；跨页的段在每一页里各自包好信封。 */
function pageSegs(nonce: string, segs: readonly Seg[], page: number): { text: string; pages: number } {
  const total = segs.reduce((n, s) => n + s.text.length, 0);
  const pages = Math.max(1, Math.ceil(total / PAGE_CHARS));
  if (page > pages) throw new Error(`只有 ${pages} 页，没有第 ${page} 页`);
  const from = (page - 1) * PAGE_CHARS;
  const to = from + PAGE_CHARS;
  const out: string[] = [];
  let off = 0;
  for (const s of segs) {
    const a = Math.max(from, off);
    const b = Math.min(to, off + s.text.length);
    if (a < b) out.push(renderSeg(nonce, s, s.text.slice(a - off, b - off)));
    off += s.text.length;
  }
  return { text: out.join("\n"), pages };
}

/** 分页输出；只有一页时不加页脚（M1 的 work_order_read 只有一页，写法不变）。 */
function withPages(nonce: string, segs: readonly Seg[], page: number | undefined): string {
  const p = page ?? 1;
  const { text, pages } = pageSegs(nonce, segs, p);
  if (pages <= 1) return text;
  const note = p < pages ? `（第 ${p}/${pages} 页，下一页请带 page=${p + 1}）` : `（第 ${p}/${pages} 页，已经是最后一页）`;
  return `${text}\n${note}`;
}

// ---------- 身份、归属和名册 ----------

/** 没有 role 的 Dot（M1 留下的）一律算专业 Dot。 */
function roleOf(dot: Pick<Dot, "role">): DotRole {
  return dot.role ?? "specialist";
}

/** 只有总 Dot 才有的工具：会话的工具集里本来就没有（第 1 层），这里再挡一次（第 3 层）。 */
function requireChief(ctx: ReadToolContext, tool: string): void {
  if (ctx.role !== "chief") throw new Error(`没有工具 ${tool}`);
}

/** 普通会话没有当前单号。仅允许同一负责人继续查阅自己的普通单。 */
function visibleWorkspace(ctx: ReadToolContext, ws: Workspace): boolean {
  if (!ctx.dot.projectIds.includes(ws.projectId)) return false;
  if (!ws.workOrderId) return true;
  const order = ctx.store.get("workOrders", ws.workOrderId);
  return !!order && !order.managed && order.dotId === ctx.dot.id && order.status !== "rejected" && order.status !== "canceled";
}

function ownAgent(ctx: ReadToolContext, agentId: string): Agent {
  const a = ctx.store.get("agents", agentId);
  if (!a || a.dotId !== ctx.dot.id) throw new Error(`找不到你的 Agent ${agentId}（只能看自己派出的 Agent）`);
  return a;
}

function docRulesForAgent(ctx: ReadToolContext, a: Agent): string[] {
  const ws = a.workspaceId ? ctx.store.get("workspaces", a.workspaceId) : null;
  const p = ws ? ctx.store.get("projects", ws.projectId) : null;
  return p?.docRules ?? DEFAULT_DOC_RULES;
}

/** "名字（编号）"；调用方自己写"你"。 */
function dotLabel(ctx: ReadToolContext, dotId: string | null): string {
  if (!dotId) return "（没有）";
  if (dotId === ctx.dot.id) return "你";
  const d = ctx.store.get("dots", dotId);
  return d ? `${short(d.name, 60)}（${d.id}）` : `${dotId}（已不存在）`;
}

function projectLabel(p: Project): string {
  return `${short(p.name, 60)}（${p.id}）`;
}

/** 当前会话是 M1 留下的旧会话（m2-spec 3.6 第 3 条）。还没有会话的按新会话算。 */
function legacySession(ctx: ReadToolContext, dot: Dot): boolean {
  if (!dot.currentSessionId) return false;
  const s = ctx.store.get("dotSessions", dot.currentSessionId);
  return s !== null && (s.toolsetVersion ?? 1) < MIN_TOOLSET_FOR_DOT_WORK;
}

function specialistDots(ctx: ReadToolContext): Dot[] {
  return ctx.store.find("dots", {}, { orderBy: "createdAt" }).filter((d) => !d.archivedAt && roleOf(d) === "specialist");
}

function dotStatusText(d: Dot): string {
  if (d.status === "paused") return `paused，原因 ${d.pauseReason ?? "未知"}`;
  if (d.status === "error") return `error${d.errorMessage ? `：${short(d.errorMessage, 200)}` : ""}`;
  return d.status;
}

/** 按 (createdAt, 编号) 升序排，和读模型 find 的 orderBy: "createdAt" 同一个次序（core 的 sortAndLimit）。 */
function byCreated<T extends { id: string; createdAt: string }>(rows: T[]): T[] {
  return sortAndLimit(rows, { orderBy: "createdAt" }, (e) => e.id);
}

function planProgress(w: WorkOrder): string {
  const done = w.plan.filter((s) => s.status === "done" || s.status === "skipped").length;
  return `${done}/${w.plan.length}`;
}

function holdsSlot(a: Agent): boolean {
  if (!AGENT_HOLDS_SLOT.includes(a.status)) return false;
  return !(a.status === "stopping" && a.stopping?.timedOut);
}

// ---------- capabilities ----------

/** 这个 Dot 现在的会话认不认识 agent_spawn 的 agent 参数（工具集第 4 版，m4-spec 8.1）。更旧的会话只能派 Codex，照旧只写 Codex。 */
function selectsRuntime(ctx: ReadToolContext): boolean {
  const sid = ctx.dot.currentSessionId;
  const s = sid ? ctx.store.get("dotSessions", sid) : null;
  return s !== null && (s.toolsetVersion ?? 1) >= RUNTIME_SELECT_MIN_TOOLSET;
}

/** 工具集第 1～3 版的写法：只写 Codex（第 3 版的 agent_spawn 一律派 Codex，m4-spec 8.1）。 */
function legacyCodexLines(ctx: ReadToolContext, forSpawning: boolean): string[] {
  const s = ctx.store.settings();
  const codex = ctx.store.system()?.codex;
  const lines: string[] = [];
  const login = codex?.loggedIn === true ? "已登录" : codex?.loggedIn === false ? "未登录" : "登录状态未知";
  lines.push(`外部智能体：codex（版本 ${codex?.version ?? "未知"}，${login}${codex?.message ? `，${codex.message}` : ""}）`);
  if (forSpawning) {
    lines.push(`模型：默认 ${s.codex.defaultModel ?? "Codex 自己的默认模型"}；agent_spawn 的 model 参数可以指定其他 Codex 模型`);
    const models = codex?.models ?? [];
    lines.push(models.length > 0 ? `可选模型：${models.join("、")}` : "可选模型：还没有读到 Codex 的模型列表");
  }
  return lines;
}

/** 条目的版本和状态："Codex（版本 0.169.0，已登录）"。Codex 的版本、登录照旧从老的探测（system.codex）读。 */
function runtimeHead(ctx: ReadToolContext, rt: AgentRuntime): string {
  const st = rt.status;
  const note = st.versionMessage ? `；${short(st.versionMessage, 200)}` : "";
  if (rt.kind === "codex") {
    const codex = ctx.store.system()?.codex;
    const login = codex?.loggedIn === true ? "已登录" : codex?.loggedIn === false ? "未登录" : "登录状态未知";
    const extra = codex?.message ? `，${short(codex.message, 200)}` : "";
    return `${runtimeKindLabel(rt)}（版本 ${st.version ?? codex?.version ?? "未知"}，${login}${extra}${note}）`;
  }
  const state = st.state === "ready" ? "可用" : "还没检测完，可以照常派";
  return `${runtimeKindLabel(rt)}（版本 ${st.version ?? "未知"}，${state}${note}）`;
}

/** 模型（m4-spec 8.1）：model 参数按这里的列表校验，列表为空的不校验。 */
function runtimeModels(ctx: ReadToolContext, rt: AgentRuntime): string {
  const dflt =
    rt.kind === "codex"
      ? ctx.store.settings().codex.defaultModel
      : rt.kind === "builtin"
        ? (rt.builtin?.model?.modelId ?? rt.defaultModel)
        : rt.defaultModel;
  const models = rt.status.models.length > 0 ? rt.status.models : rt.kind === "codex" ? (ctx.store.system()?.codex.models ?? []) : [];
  const head = `模型：默认 ${dflt ?? `${runtimeKindLabel(rt)} 自己的默认模型`}`;
  return models.length > 0 ? `${head}；可选模型：${models.map((m) => short(m, 80)).join("、")}` : `${head}；还没有读到模型列表，model 不校验`;
}

/** 批准和实际约束（m4-spec 3.2、3.5）：按不联网算；联网开关打开的一律要批准。 */
function runtimeApproval(rt: AgentRuntime): string {
  const levels = supportedLevels(rt);
  const free = levels.filter((l) => !needsSpawnApproval(rt, l, false));
  const strict = levels.find((l) => l !== "full_access");
  const approval =
    free.length > 0
      ? `不联网的${free.map((l) => PRESET_LABEL[l]).join("、")}不用用户批准，其余要批准`
      : `派活都要用户批准（${spawnApprovalReason(rt, runtimeKindLabel(rt), strict ?? "full_access", false)}）`;
  const limits = strict ? `；${PRESET_LABEL[strict]}等档位的实际约束：${enforcementText(rt, enforcement(rt, strict, false))}` : "；只支持完全访问，什么都不限";
  return `${approval}${limits}`;
}

/**
 * 服务器上 Codex 的沙箱用不了（m7-spec 8.3，D-349）：写明是哪台、为什么；本机、别的条目、沙箱能用或还没探测完的返回 null。
 * 这台机器上的 Codex 只有完全访问，每次派活都要用户批准。
 */
function codexNoSandboxWhere(ctx: ReadToolContext, machineId: string | null | undefined): string | null {
  if (!machineId) return null;
  const m = ctx.store.get("machines", machineId);
  const sb = m?.facts?.sandbox ?? null;
  if (!m || sb === null || sb.state !== "unavailable") return null;
  return `服务器 ${short(m.name, 60)} 上 Codex 的沙箱用不了（${short(sb.reason.replace(/\s+/g, " ").trim(), 200)}）`;
}

const NO_SANDBOX_ONLY_FULL = "这台服务器上的 Codex 只能用完全访问（preset=full_access），别的档位会被拒绝；每次派活都要用户批准，批准卡上写明它能读写用户在那台服务器上能碰的所有文件、能改到那台服务器上别的工作区";

/** 能力差异（m4-spec 6.2）：插话、恢复会话、汇报方式。没有沙箱的服务器上（onlyFull），电脑任务也只有完全访问。 */
function runtimeAbilities(rt: AgentRuntime, onlyFull = false): string {
  const c = rt.status.capabilities ?? fallbackCapabilities(rt.kind);
  const steer =
    c.turns.steering === "none"
      ? "不能中途插话：发给它的消息排到这一轮结束"
      : c.turns.steering === "after_tools"
        ? "能中途插话（等当前工具结束）"
        : "能中途插话";
  const resume = c.sessions.resumable ? "能恢复会话" : "不能恢复会话：进程退出后开新会话，平台附上原来的简报和最近一次汇报";
  const report =
    c.reports.supportsMcp || rt.kind === "builtin"
      ? ""
      : "；没有 submit_report，按格式写最后一条回复，平台从里面读汇报";
  const host = c.execution;
  const hostLevels = host ? [host.hostReadOnly && !onlyFull ? "只读" : "", host.hostWorkspaceWrite && !onlyFull ? "仅工作目录可写" : "", host.hostFullAccess ? "完全访问（需主机写入独占）" : ""].filter(Boolean) : [];
  return `${steer}；${resume}${report}；电脑任务：${hostLevels.length ? hostLevels.join("、") : "尚未支持"}`;
}

/**
 * 外部智能体一节（m4-spec 7.3、8.2）：能派的条目每个一段；停用或不可用的不给派，只在末尾各写一行原因。
 * forSpawning=false（总 Dot）只写名字、版本和状态。
 */
function runtimeLines(ctx: ReadToolContext, forSpawning: boolean): string[] {
  const dflt = ctx.store.settings().agents.defaultRuntime;
  const all = allRuntimes(ctx.store, new Date(ctx.nowMs).toISOString());
  const usable = all.filter((rt) => unusableReason(rt) === null);
  const lines = [forSpawning ? "外部智能体（agent_spawn 的 agent 参数填名字）：" : "外部智能体："];
  for (const rt of usable) {
    const name = `${short(rt.name, 60)}${rt.id === dflt ? "（默认）" : ""}`;
    if (!forSpawning) {
      lines.push(`- ${name}：${runtimeHead(ctx, rt)}`);
      continue;
    }
    const noSandbox = rt.kind === "codex" ? codexNoSandboxWhere(ctx, rt.machineId) : null;
    if (noSandbox !== null) {
      lines.push(`- ${name}：${runtimeHead(ctx, rt)}。${runtimeModels(ctx, rt)}。档位：只有完全访问（${noSandbox}）。${NO_SANDBOX_ONLY_FULL}。${runtimeAbilities(rt, true)}。`);
      continue;
    }
    lines.push(`- ${name}：${runtimeHead(ctx, rt)}。${runtimeModels(ctx, rt)}。档位：${levelsText(rt)}。${runtimeApproval(rt)}。${runtimeAbilities(rt)}。`);
  }
  if (usable.length === 0) lines.push("- 现在没有能用的外部智能体，请用户在设置里启用或配置");
  // 不可用的不给派，但写明是哪个、为什么，Dot 才能告诉用户去设置里处理什么（比如 Codex 没登录）
  const off = all.filter((rt) => unusableReason(rt) !== null);
  if (off.length > 0) {
    lines.push(`另有 ${off.length} 个条目不可用，要用请用户在设置里处理：`);
    for (const rt of off) lines.push(`- ${short(unusableReason(rt)!, 160)}`);
  }
  return lines;
}

function codexLines(ctx: ReadToolContext, forSpawning: boolean): string[] {
  const { store } = ctx;
  const s = store.settings();
  const lines = selectsRuntime(ctx) ? runtimeLines(ctx, forSpawning) : legacyCodexLines(ctx, forSpawning);
  // 只读出占名额状态的那几个（stopping 还要看是不是超时了），其余只数个数：不读几个月来已归档的 Agent（D-03）。
  const used = store.find("agents", { status: AGENT_HOLDS_SLOT }).filter(holdsSlot).length;
  const slot = `并发名额：上限 ${s.maxConcurrentAgents}，占用 ${used}，剩余 ${Math.max(0, s.maxConcurrentAgents - used)}`;
  if (forSpawning) lines.push(`${slot}（名额满了新 Agent 会排队）`);
  else {
    const running = store.count("agents", { status: AGENT_RUNNING });
    const queued = store.count("agents", { status: "queued" });
    lines.push(`${slot}；在跑的 Agent ${running} 个，排队 ${queued} 个（你不能派 Agent，只能用 agent_list 只读查看）`);
  }
  for (const acc of store.find("accounts", {})) {
    const limited = acc.limitedUntil !== null && Date.parse(acc.limitedUntil) > ctx.nowMs;
    lines.push(`账号 ${acc.label}（${acc.id}）：${limited ? `受限，预计 ${acc.limitedUntil} 恢复` : "可用"}`);
  }
  return lines;
}

/** 信息搜集的情况（m2-spec 3.2 的 capabilities、4.6）。 */
function infoLines(ctx: ReadToolContext): string[] {
  const s = ctx.store.settings().info;
  const lines: string[] = [];
  lines.push(s.model ? `模型：${s.model.provider}/${s.model.modelId}` : "模型：用户还没有配置信息搜集模型，现在用不了 info_search");
  const running = ctx.store.count("infoTasks", { status: "running" });
  const waiting = ctx.store.count("infoTasks", { status: ["queued", "awaiting_approval"] });
  lines.push(`在跑 ${running} 个，排队 ${waiting} 个，同时最多跑 ${s.maxConcurrent} 个`);
  const mine = ctx.store.count("infoTasks", { dotId: ctx.dot.id, status: INFO_TASK_ACTIVE });
  lines.push(`你发起、还没结束的 ${mine} 个；每个 Dot 排着的和在跑的合计最多 ${s.maxQueuedPerDot} 个`);
  const sources = s.searchSources.filter((x) => x.enabled);
  lines.push(
    sources.length > 0
      ? `搜索来源：${sources.map((x) => `${short(x.label, 60)}（${x.id}，${x.kind}）`).join("、")}`
      : "搜索来源：没有启用的，web 模式只能抓取已知网址",
  );
  const mcp = s.mcpServers.filter((m) => m.enabled && m.allowedTools.length > 0);
  lines.push(
    mcp.length > 0
      ? `MCP 工具（web 模式）：${mcp.map((m) => `${short(m.label, 60)}：${m.allowedTools.map((t) => short(t.name, 60)).join("、")}`).join("；")}`
      : "MCP 工具：没有",
  );
  if (ctx.role === "chief") {
    lines.push(
      s.allowedDirs.length > 0
        ? `本地模式能读的目录：${s.allowedDirs.join("、")}`
        : "本地模式能读的目录：没有（用户没有设置允许读的目录），现在用不了 mode=local",
    );
  } else {
    lines.push("本地模式能读的：只有你绑定项目的工作区（用 workspaceIds 指定，不填用项目目录）");
  }
  if (s.webRequiresApproval) lines.push("web 模式要先等用户批准");
  return lines.map((l) => `- ${l}`);
}

/** 专业 Dot 的"其他 Dot"名册（给 dot_send 用，D-57 第 2 条）。 */
function otherDotLines(ctx: ReadToolContext): string[] {
  const others = ctx.store
    .find("dots", {}, { orderBy: "createdAt" })
    .filter((d) => !d.archivedAt && d.id !== ctx.dot.id)
    .sort((a, b) => Number(roleOf(b) === "chief") - Number(roleOf(a) === "chief"));
  if (others.length === 0) return ["没有。"];
  return others.map((d) => {
    const legacy = legacySession(ctx, d) ? `（${LEGACY_SESSION_TEXT}）` : "";
    if (roleOf(d) === "chief") return `- 总 Dot ${dotLabel(ctx, d.id)}${legacy}`;
    const charter = firstLine(d.charter);
    return `- 专业 Dot ${dotLabel(ctx, d.id)}${charter ? `：${charter}` : ""}${legacy}`;
  });
}

/**
 * 能在哪几台服务器上派电脑任务（m7-spec 11.1，D-353）：只列这个 Dot 的 hostMachineIds 里的机器、连没连着和名额。
 * 第 8 版之前的会话看不到 target.machineId，只说一句要接替。
 */
function hostMachineLines(ctx: ReadToolContext, toolsetVersion: number): string[] {
  const machines = (ctx.dot.hostMachineIds ?? []).map((id) => ctx.store.get("machines", id)).filter((m) => m !== null && m !== undefined);
  if (machines.length === 0) return [];
  if (toolsetVersion < 8) return [`用户允许你在 ${machines.length} 台服务器上派电脑任务，但当前会话需要接替到第 8 版工具集才能指定服务器。`];
  const lines = ["可以用 target.machineId 在这些服务器上派电脑任务（以用户在那台服务器上的账号运行；不给 machineId 就在用户这台电脑上）："];
  for (const m of machines) {
    const inUse = ctx.store.find("agents", { executionKind: "host", status: ["starting", "running", "waiting", "finishing", "stopping"] }).filter((a) => a.machineId === m.id).length;
    const link = m.link.state === "ready" ? "连着" : "现在连不上，派了会排队等它连上";
    const noSandbox = codexNoSandboxWhere(ctx, m.id);
    const sandbox = noSandbox !== null ? `；${noSandbox}：${NO_SANDBOX_ONLY_FULL}` : (m.facts?.sandbox ?? null) === null ? "；沙箱还没探测完，派了会排队等探测完" : "";
    lines.push(`  - 服务器 ${m.name}（machineId ${m.id}，${link}），名额 ${inUse}/${m.settings.maxConcurrentHostAgents}${sandbox}`);
  }
  return lines;
}

/** 专业 Dot 的 capabilities：M1 的内容不变，后面加其他 Dot 的名册和信息搜集的情况（m2-spec 3.2）。 */
function specialistCapabilities(ctx: ReadToolContext, p: { query?: string | undefined }): string {
  const { store, dot } = ctx;
  const q = p.query?.trim().toLowerCase() ?? "";
  const lines = codexLines(ctx, true);
  lines.push(`你的权限上限：${dot.permissionCeiling}`);
  const session = dot.currentSessionId ? store.get("dotSessions", dot.currentSessionId) : null;
  const hostAllowed = dot.allowHostAgents && (session?.toolsetVersion ?? 0) >= 6;
  // 本机的名额只算本机的电脑任务（服务器上的各按机器算，m7-spec 11.2）
  const hostInUse = store.find("agents", { executionKind: "host", status: ["starting", "running", "waiting", "finishing", "stopping"] }).filter((a) => (a.machineId ?? null) === null).length;
  lines.push(`电脑任务：${hostAllowed ? "允许，用 agent_spawn 的 target.kind=host；不需要项目或工作区，默认使用只读" : dot.allowHostAgents ? "已经允许，但当前会话需要接替到第 6 版工具集" : "用户尚未允许；请用户在 Dot 设置中开启"}。名额 ${hostInUse}/${store.settings().maxConcurrentHostAgents}。`);
  if (hostAllowed) lines.push(...hostMachineLines(ctx, session?.toolsetVersion ?? 0));
  lines.push("", "绑定的项目和工作区：");
  let shown = 0;
  for (const pid of dot.projectIds) {
    const proj = store.get("projects", pid);
    if (!proj) continue;
    const wss = store
      .find("workspaces", { projectId: pid }, { orderBy: "createdAt" })
      .filter((w) => w.kind !== "merge_temp" && w.status !== "removed" && w.status !== "removing" && visibleWorkspace(ctx, w));
    const projHit = q === "" || proj.name.toLowerCase().includes(q) || proj.id.toLowerCase().includes(q);
    const wsHits = wss.filter(
      (w) => projHit || [w.id, w.branch ?? "", w.shortName ?? "", w.path].some((x) => x.toLowerCase().includes(q)),
    );
    if (!projHit && wsHits.length === 0) continue;
    shown++;
    lines.push(`- 项目 ${proj.name}（${proj.id}，默认分支 ${proj.defaultBranch}${proj.isGitRepo ? "" : "，不是 git 仓库"}）：${oneLine(proj.description, 200) || "没有简介"}`);
    if (wsHits.length === 0) lines.push("  还没有工作区，可以用 workspace_request 申请");
    for (const w of wsHits) {
      const br = w.branch ? `，分支 ${w.branch}` : "";
      const wo = w.workOrderId ? `，任务单 ${w.workOrderId}` : "";
      lines.push(`  - 工作区 ${w.id}（${w.kind}，${w.status}${br}${wo}）`);
    }
  }
  if (shown === 0) lines.push(q === "" ? "没有绑定项目。" : `没有和"${p.query}"匹配的项目或工作区。`);
  // M1 留下的旧会话（toolsetVersion 1）没有 dot_send、info_search，工具说明也还是 M1 的（m2-spec 3.6 第 2 条、D-118）：
  // 照 M1 只返回上面这些，不列它用不了的工具要的名册和信息搜集情况。
  if (legacySession(ctx, dot)) return lines.join("\n");
  lines.push("", "其他 Dot（dot_send 用这里的编号）：", ...otherDotLines(ctx));
  lines.push("", "信息搜集（info_search）：", ...infoLines(ctx));
  return lines.join("\n");
}

/**
 * 总 Dot 的 capabilities（m2-spec 3.2）：所有项目（没人绑定的也列，只读，design 5.6）、专业 Dot 名册、
 * Codex 的全局名额和在跑的 Agent 数、信息搜集的情况。
 */
function chiefCapabilities(ctx: ReadToolContext): string {
  const { store } = ctx;
  const lines = codexLines(ctx, false);
  const dots = specialistDots(ctx);
  lines.push("", "项目（你只能只读查看，读不到仓库里的内容；要了解代码请给负责的专业 Dot 下任务单）：");
  const projects = store.find("projects", {}, { orderBy: "createdAt" });
  if (projects.length === 0) lines.push("还没有项目。");
  for (const proj of projects) {
    const bound = dots.filter((d) => d.projectIds.includes(proj.id)).map((d) => dotLabel(ctx, d.id));
    const desc = short(proj.description, 200) || "没有简介";
    const git = proj.isGitRepo ? "" : "，不是 git 仓库";
    lines.push(`- ${projectLabel(proj)}${git}：${desc}；${bound.length > 0 ? `绑定的专业 Dot：${bound.join("、")}` : "没有专业 Dot 绑定"}`);
  }
  lines.push("", "专业 Dot 名册：");
  if (dots.length === 0) lines.push("还没有专业 Dot。需要时用 dot_propose 建议用户新建。");
  for (const d of dots) {
    const projs = d.projectIds.flatMap((id) => {
      const p = store.get("projects", id);
      return p ? [projectLabel(p)] : [];
    });
    const sess = legacySession(ctx, d) ? LEGACY_SESSION_TEXT : "会话：新版";
    lines.push(`- ${dotLabel(ctx, d.id)} [${dotStatusText(d)}]：${projs.length > 0 ? `项目 ${projs.join("、")}` : "没有绑定项目"}${d.allowHostAgents ? "；允许派电脑任务" : ""}；${sess}`);
  }
  lines.push("", "信息搜集（info_search）：", ...infoLines(ctx));
  return lines.join("\n");
}

/**
 * 平台拼的列表里没有平台包的信封，整段转义信封标记（m1-spec 3.3）：里面有别人写的名字、标题、说明，
 * 有 Codex 探测回来的文字，也有 Dot 自己写的编号、分支名；有的地方已经用 short() 转义过，再转义一次不变。
 * capabilities、agent_list、work_order_list、dot_list、dot_status 都这样出。
 */
function platformText(text: string): string {
  return escapeEnvelope(text);
}

export function capabilities(ctx: ReadToolContext, p: { query?: string | undefined }): string {
  ctx = { ...ctx, store: legacyView(ctx.store) };
  return platformText(ctx.role === "chief" ? chiefCapabilities(ctx) : specialistCapabilities(ctx, p));
}

// ---------- agent_list ----------

interface AgentListParams {
  /** 只有总 Dot 有：按归属的专业 Dot 筛。 */
  dotId?: string | undefined;
  workOrderId?: string | undefined;
  status?: string | undefined;
}

function listCapped(rows: string[], what: string): string {
  if (rows.length <= LIST_MAX) return rows.join("\n");
  return [...rows.slice(0, LIST_MAX), `（其余 ${rows.length - LIST_MAX} ${what}没有列出，请加筛选条件）`].join("\n");
}

/**
 * 专业 Dot 只列自己的 Agent（M1 不变）；总 Dot 列所有 Agent，只读（D-104、design 6.2），
 * 用户直接建、还没交给 Dot 的，归属写"用户"（m2-spec 3.2）。默认都不列归档的。
 */
export function agentList(ctx: ReadToolContext, p: AgentListParams): string {
  ctx = { ...ctx, store: legacyView(ctx.store) };
  const chief = ctx.role === "chief";
  const where: Where<Agent> = chief ? {} : { dotId: ctx.dot.id };
  if (chief && p.dotId !== undefined) where.dotId = p.dotId;
  if (p.workOrderId !== undefined) where.workOrderId = p.workOrderId;
  // 状态条件下推到查询（走 agents_by_status / agents_by_dot），不把已归档的历史读出来再筛（D-03）。
  where.status = p.status === undefined ? AGENT_NOT_ARCHIVED : (p.status as AgentStatus);
  const rows = ctx.store.find("agents", where, { orderBy: "createdAt" });
  if (rows.length === 0) return "没有符合条件的 Agent。";
  const text = (s: string, max: number) => (chief ? short(s, max) : oneLine(s, max));
  return platformText(listCapped(
    rows.map((a) => {
      const extra: string[] = [];
      if (chief) extra.push(a.dotId ? `归属 ${dotLabel(ctx, a.dotId)}` : "归属 用户（直接建的，还没交给 Dot）");
      extra.push(`工作区 ${a.workspaceId}`, a.preset);
      if (a.workOrderId) extra.push(`任务单 ${a.workOrderId}`);
      // "未挂任务单"和状态板同一个条件（core 的 isUntrackedAgent，m2-spec 2.3、3.3、6.3）：交接过来、没挂任务单、没归档。
      else if (isUntrackedAgent(a)) extra.push("交接过来、未挂任务单");
      if (a.queuedReason) extra.push(`排队原因 ${a.queuedReason}`);
      if (a.limited?.resumeAt) extra.push(`预计 ${a.limited.resumeAt} 恢复`);
      if (a.failReason) extra.push(`失败原因：${text(a.failReason, 120)}`);
      extra.push(`已跑 ${a.turnCount} 轮`);
      return `- ${a.id} [${a.status}] ${text(a.title, 120)}（${extra.join("，")}）`;
    }),
    "个 Agent ",
  ));
}

// ---------- agent_read ----------

type ItemRender = (it: Item) => string | null;

function pageItems(ctx: ReadToolContext, agentId: string, after: number, render: ItemRender): { body: string; next: number | null } {
  const parts: string[] = [];
  let used = 0;
  let cursor = after;
  for (;;) {
    const batch = ctx.store.items(agentId, cursor, 200);
    if (batch.length === 0) return { body: parts.join("\n"), next: null };
    for (const it of batch) {
      let s = render(it);
      if (s === null) {
        cursor = it.ordinal;
        continue;
      }
      if (parts.length > 0 && used + s.length + 1 > PAGE_CHARS) return { body: parts.join("\n"), next: cursor };
      if (s.length > PAGE_CHARS) s = clip(s, PAGE_CHARS - 50);
      parts.push(s);
      used += s.length + 1;
      cursor = it.ordinal;
    }
  }
}

function renderMessage(it: Item): string | null {
  if (it.type === "user_message") return `[#${it.ordinal} 发给 Agent] ${it.text ?? ""}`;
  if (it.type === "assistant_message") return `[#${it.ordinal} Agent] ${it.text ?? ""}`;
  return null;
}

function renderTimeline(docRules: readonly string[]): ItemRender {
  return (it) => {
    const head = `#${it.ordinal} ${it.type} [${it.status}]`;
    switch (it.type) {
      case "user_message":
        return `${head} 收到：${oneLine(it.text ?? "", 500)}`;
      case "assistant_message":
        return `${head} Agent：${clip(it.text ?? "", 2000)}`;
      case "reasoning":
        return `${head} ${oneLine(it.text ?? "", 300)}`;
      case "command": {
        const cmd = it.command ?? "";
        const exit = it.exitCode === null ? "" : `，退出码 ${it.exitCode}`;
        const src = sourceFilesRead(cmd, docRules);
        let out = "";
        if (it.outputTail) {
          const n = it.outputTail.split("\n").length;
          out = src.length > 0 ? `\n  （读的是源码 ${src.join("、")}，输出 ${n} 行，已省略）` : `\n  ${clip(it.outputTail, 1500).replaceAll("\n", "\n  ")}`;
        }
        return `${head}${exit} $ ${oneLine(cmd, 400)}${out}`;
      }
      case "file_change": {
        const files = (it.files ?? []).map((f) => `${f.path}（${f.kind}${f.added !== null ? ` +${f.added}` : ""}${f.removed !== null ? ` -${f.removed}` : ""}）`);
        return `${head} 改动 ${files.join("、") || "（没有文件）"}`;
      }
      case "approval_request":
      case "question":
        return `${head}${it.requestId ? ` 请求 ${it.requestId}` : ""}：${oneLine(it.text ?? "", 500)}`;
      default:
        return `${head} ${oneLine(it.text ?? "", 500)}`;
    }
  };
}

function renderChanges(ctx: ReadToolContext, a: Agent): string {
  const files = new Map<string, { kind: string; added: number; removed: number; unknown: boolean }>();
  let after = -1;
  for (;;) {
    const batch = ctx.store.items(a.id, after, 500);
    if (batch.length === 0) break;
    for (const it of batch) {
      after = it.ordinal;
      if (it.type !== "file_change") continue;
      for (const f of it.files ?? []) {
        const cur = files.get(f.path) ?? { kind: f.kind, added: 0, removed: 0, unknown: false };
        cur.kind = f.kind;
        if (f.added === null || f.removed === null) cur.unknown = true;
        cur.added += f.added ?? 0;
        cur.removed += f.removed ?? 0;
        files.set(f.path, cur);
      }
    }
  }
  const lines = [`改动的文件（${files.size} 个）：`];
  for (const [path, f] of [...files.entries()].sort(([x], [y]) => (x < y ? -1 : 1))) {
    lines.push(`- ${path}（${f.kind}，+${f.added} -${f.removed}${f.unknown ? "，部分行数未知" : ""}）`);
  }
  const turns = ctx.store.find("agentTurns", { agentId: a.id }, { orderBy: "ordinal" });
  const scoped = turns.filter((t) => t.scope !== null || t.checkpointCommit !== null);
  if (scoped.length > 0) lines.push("", "各轮的改动范围检查：");
  for (const t of scoped) {
    const parts: string[] = [];
    if (t.scope) {
      parts.push(t.scope.declared ? "声明了范围" : "没有声明范围");
      parts.push(`改了 ${t.scope.changed.length} 个文件`);
      if (t.scope.outOfScope.length > 0) parts.push(`越界：${t.scope.outOfScope.join("、")}`);
    }
    if (t.checkpointCommit) parts.push(`检查点 ${t.checkpointCommit.slice(0, 12)}`);
    lines.push(`- 第 ${t.ordinal} 轮（${t.id}）：${parts.join("，")}`);
  }
  return lines.join("\n");
}

/** 一轮汇报的全文（agent_read 的 report，和任务单里转交的报告共用）。turnId 为空取最近一份有汇报的。 */
async function renderReport(ctx: ReadToolContext, agentId: string, turnId: string | undefined): Promise<string> {
  const turns = ctx.store.find("agentTurns", { agentId }, { orderBy: "ordinal", desc: true });
  const turn = turnId ? turns.find((t) => t.id === turnId) : turns.find((t) => t.report !== null || t.reportFile !== null);
  if (!turn) throw new Error(turnId ? `${agentId} 没有轮次 ${turnId}` : `${agentId} 还没有交过汇报`);
  const lines = [`第 ${turn.ordinal} 轮（${turn.id}，${turn.status}）的汇报`];
  const r = turn.report;
  if (r) {
    lines.push(`状态：${r.status}`, `摘要：${r.summary}`);
    if (r.changes) lines.push(`改动：${r.changes}`);
    if (r.openIssues) lines.push(`遗留问题：${r.openIssues}`);
    if (r.decisionsNeeded) lines.push(`需要决定：${r.decisionsNeeded}`);
  } else if (!turn.reportFile) {
    lines.push("这一轮没有交汇报。", turn.lastAgentMessage ? `最后一条消息：${turn.lastAgentMessage}` : "");
  }
  if (turn.reportFile) {
    let full: string;
    try {
      full = await ctx.readTextFile(turn.reportFile);
    } catch (err) {
      full = `（汇报全文读不出来：${err instanceof Error ? err.message : String(err)}）`;
    }
    lines.push("", "汇报全文：", full);
  }
  return lines.join("\n");
}

export async function agentRead(ctx: ReadToolContext, p: DotToolParams<"specialist", "agent_read">): Promise<string> {
  ctx = { ...ctx, store: legacyView(ctx.store) };
  const a = ownAgent(ctx, p.agentId);
  if (a.executionKind === "host" && (p.what === "changes" || p.what === "doc_diff")) {
    throw new Error("电脑任务不适用项目变更统计和文档 diff；请查看执行过程或汇报");
  }
  const attrs: Record<string, string> = { agent: a.id };
  if (a.workOrderId) attrs.work_order = a.workOrderId;
  const kind = `${p.what}:${a.id}:${p.turnId ?? ""}:${p.path ?? ""}`;
  const start = decodeCursor(p.cursor, kind);
  let page: { body: string; next: number | null };
  let source: "agent" | "external" = "agent";
  switch (p.what) {
    case "messages":
      page = pageItems(ctx, a.id, start ?? -1, renderMessage);
      if (page.body === "" && start === null) page.body = "（还没有消息）";
      break;
    case "timeline":
      page = pageItems(ctx, a.id, start ?? -1, renderTimeline(docRulesForAgent(ctx, a)));
      if (page.body === "" && start === null) page.body = "（还没有执行记录）";
      break;
    case "changes":
      page = pageText(renderChanges(ctx, a), start ?? 0);
      break;
    case "doc_diff": {
      if (!p.path) throw new Error("doc_diff 需要 path（文档路径）");
      const rules = docRulesForAgent(ctx, a);
      if (!isDocPath(rules, p.path)) throw new Error(`${p.path} 不是文档类文件，不能看 diff（源码改动交给审查 Agent）`);
      source = "external";
      // 分页交给 docDiff：cursor 里的偏移按码点数，原样传进去，下一页的偏移原样放回 cursor（m7-spec 7.6）
      const d = await ctx.docDiff(a, p.path, start ?? 0);
      page = { body: d.text || (start === null ? "（没有改动）" : "（没有更多内容）"), next: d.nextOffset };
      break;
    }
    case "report":
      page = pageText(await renderReport(ctx, a.id, p.turnId), start ?? 0);
      break;
  }
  // 路径是 Dot 写的参数，放进信封头之前也转义。core 的 renderItem 对 attrs 的值同样会转义一遍，再转义一次不变。
  if (p.what === "doc_diff" && p.path) attrs.path = escapeEnvelope(p.path);
  return `${wrapToolContent(ctx.nonce, source, p.what, attrs, page.body)}\n${pageFooter(kind, page.next)}`;
}

// ---------- work_order_read ----------

interface WorkOrderReadParams {
  /** 总 Dot 必须带（m2-spec 第 12 节第 10 题）；专业 Dot 不带时列出在办的（M1）。 */
  workOrderId?: string | undefined;
  forwardedReport?: { agentId: string; turnId: string } | undefined;
  page?: number | undefined;
}

/**
 * 怎么看一张任务单：full 是全文（总 Dot 看任何一张、专业 Dot 看自己办理的）；
 * origin 是专业 Dot 看自己办理的单沿 basedOnWorkOrderId 引用的原单，只有结果、待决策问题、引用和转交的报告，
 * 看不到计划和对方的 Agent 详情（m2-spec 3.2，第 12 节第 28 题）。
 */
type WorkOrderView = "full" | "origin";

function planLines(w: WorkOrder): string[] {
  const lines = [w.plan.length === 0 ? "计划：还没有" : "计划："];
  for (const s of w.plan) {
    const extra: string[] = [];
    if (s.dependsOn.length > 0) extra.push(`依赖 ${s.dependsOn.join("、")}`);
    if (s.agentIds.length > 0) extra.push(`Agent ${s.agentIds.join("、")}`);
    if (s.notes) extra.push(`备注：${oneLine(s.notes, 300)}`);
    lines.push(`- ${s.id} [${s.status}] ${s.title}${extra.length > 0 ? `（${extra.join("，")}）` : ""}`);
  }
  return lines;
}

function refsLines(w: WorkOrder): string[] {
  const lines: string[] = [];
  if (w.decisionsNeeded.length > 0) lines.push("待决策问题：", ...w.decisionsNeeded.map((q) => `- ${q}`));
  const r = w.refs;
  const parts: string[] = [];
  if (r.branches.length > 0) parts.push(`分支 ${r.branches.join("、")}`);
  if (r.commits.length > 0) parts.push(`提交 ${r.commits.join("、")}`);
  if (r.paths.length > 0) parts.push(`路径 ${r.paths.join("、")}`);
  if (r.agentIds.length > 0) parts.push(`Agent ${r.agentIds.join("、")}`);
  if (parts.length > 0) lines.push(`引用：${parts.join("；")}`);
  return lines;
}

function forwardedLines(ctx: ReadToolContext, w: WorkOrder): string[] {
  if (w.forwardedReports.length === 0) return [];
  const lines = [`转交的报告（${w.forwardedReports.length} 份，读全文请带 forwardedReport: { agentId, turnId }）：`];
  for (const f of w.forwardedReports) {
    const t = ctx.store.get("agentTurns", f.turnId);
    lines.push(`- Agent ${f.agentId}${t ? ` 第 ${t.ordinal} 轮` : ""}（turnId ${f.turnId}）`);
  }
  return lines;
}

function workOrderPlatformLines(ctx: ReadToolContext, w: WorkOrder, view: WorkOrderView): string[] {
  const lines: string[] = [];
  if (w.dotId !== ctx.dot.id) lines.push(`办理：${dotLabel(ctx, w.dotId)}`);
  if (w.origin === "dot") {
    const who = w.issuerDotId === ctx.dot.id ? "你下发" : `总 Dot ${dotLabel(ctx, w.issuerDotId)}下发`;
    lines.push(`来源：${who}${w.trigger ? `（trigger=${w.trigger}）` : ""}`);
  } else lines.push("来源：用户交代");
  if (w.deadline) lines.push(`截止时间：${w.deadline}（UTC）${Date.parse(w.deadline) <= ctx.nowMs ? "，已经过了" : ""}`);
  if (view === "full") {
    if (w.plan.length > 0) lines.push(`计划进度：${planProgress(w)}`);
    if (w.acceptedAt) lines.push(`接受时间：${w.acceptedAt}`);
    if (w.stall.count > 0) lines.push(`停滞计数：${w.stall.count}`);
  }
  if (w.closedAt) lines.push(`结束时间：${w.closedAt}`);
  if (w.canceledBy) lines.push(`取消的是：${w.canceledBy === "user" ? "用户" : "下单的总 Dot"}`);
  if (w.basedOnWorkOrderId) {
    // 专业 Dot 沿引用链最多看 3 层：已经在第 3 层的原单，再往上的看不到，不要指给它去读。
    const viewable = ctx.role === "chief" || w.dotId === ctx.dot.id || isCitedOrigin(ctx, w.basedOnWorkOrderId);
    lines.push(`引用的原单：${w.basedOnWorkOrderId}${viewable ? "（可以用 work_order_read 查看）" : "（超过 3 层，你看不到）"}`);
  }
  return lines;
}

/**
 * 一张任务单分成几段，按谁写的标来源（m2-spec 3.5"来源标注"）：
 * 标题、说明、验收标准是下单的一方写的（总 Dot 下发的是总 Dot，用户交代的是办理的 Dot 登记时写的）；
 * 进度、受阻、结果、拒绝理由、计划是办理的 Dot 写的；待决策问题和引用以最近一次写的为准，
 * 总 Dot 下发的单两边都可能写过，读的人一律当作对方写的。
 *
 * kind 只在"总 Dot 写给办理方的那段单子"上用 work_order：系统提示词把 source=dot kind=work_order 当作总 Dot 下给你的任务单
 * （职责内的工作分派，m2-spec 3.4），别的段落都只是同事写的信息，用 work_order_text；引用的原单用 work_order_origin。
 * 不然另一个专业 Dot 写在原单上的结果、或者自己写过的待决策问题，都会被当成总 Dot 的分派。
 */
function workOrderSegs(ctx: ReadToolContext, w: WorkOrder, view: WorkOrderView): Seg[] {
  const me = ctx.dot.id;
  const textAuthor = w.origin === "dot" ? w.issuerDotId : w.dotId;
  const sharedAuthor = w.origin === "dot" ? (me === w.dotId ? w.issuerDotId : w.dotId) : w.dotId;
  const attrs = { work_order: w.id };
  const segs: Seg[] = [];
  const otherKind = view === "origin" ? "work_order_origin" : "work_order_text";
  const add = (author: string | null, lines: string[], kind = otherKind) => addLines(ctx, segs, author, kind, attrs, lines);
  const titleOwn = textAuthor === me;
  add(null, [titleOwn ? `${w.id} [${w.status}] ${w.title}` : `${w.id} [${w.status}]`]);
  if (view === "origin") add(null, ["（这是你办理的任务单引用的原单：只能看结果、待决策问题、引用和转交的报告）"]);
  add(null, workOrderPlatformLines(ctx, w, view));
  const head: string[] = [];
  if (!titleOwn) head.push(`标题：${w.title}`);
  if (view === "full") {
    if (w.description) head.push(`说明：${w.description}`);
    if (w.acceptanceCriteria) head.push(`验收标准：${w.acceptanceCriteria}`);
  }
  const assignment = view === "full" && w.origin === "dot" && me === w.dotId && textAuthor === w.issuerDotId;
  add(textAuthor, head, assignment ? "work_order" : otherKind);
  const body: string[] = [];
  if (view === "full") {
    if (w.progress) body.push(`进度：${w.progress}`);
    if (w.inputRequired) body.push(`需要补充：${w.inputRequired}`);
    if (w.blockedReason) body.push(`受阻原因：${w.blockedReason}`);
  }
  if (w.result) body.push(`结果：${w.result}`);
  if (w.rejectReason) body.push(`拒绝理由：${w.rejectReason}`);
  if (view === "full") body.push(...planLines(w));
  add(w.dotId, body);
  add(sharedAuthor, refsLines(w));
  add(null, forwardedLines(ctx, w));
  return segs;
}

/** 这张单是不是调用方办理的某张单沿 basedOnWorkOrderId 引用的原单（最多 3 层）。 */
function isCitedOrigin(ctx: ReadToolContext, targetId: string): boolean {
  for (const w of ctx.store.find("workOrders", { dotId: ctx.dot.id })) {
    let cur = w.basedOnWorkOrderId;
    for (let depth = 0; cur !== null && depth < BASED_ON_MAX_DEPTH; depth++) {
      if (cur === targetId) return true;
      cur = ctx.store.get("workOrders", cur)?.basedOnWorkOrderId ?? null;
    }
  }
  return false;
}

type ReportRef = { agentId: string; turnId: string };

function hasRef(list: readonly ReportRef[], ref: ReportRef): boolean {
  return list.some((f) => f.agentId === ref.agentId && f.turnId === ref.turnId);
}

/** 转交的一份原始报告的全文，分页，标 source=agent（m2-spec 3.2、3.5）。head 是平台写的一行出处。 */
async function reportPages(ctx: ReadToolContext, head: string, ref: ReportRef, attrs: Record<string, string>, page: number | undefined): Promise<string> {
  const text = await renderReport(ctx, ref.agentId, ref.turnId);
  const segs: Seg[] = [{ text: head }, { text, item: { source: "agent", kind: "forwarded_report", attrs: { agent: ref.agentId, turn: ref.turnId, ...attrs } } }];
  return withPages(ctx.nonce, segs, page);
}

/** 任务单上转交的一份原始报告的全文，分页（m2-spec 3.2、3.5）。只能读这张单转交过的。 */
function forwardedReportRead(ctx: ReadToolContext, w: WorkOrder, ref: ReportRef, page: number | undefined): Promise<string> {
  return reportPages(ctx, `任务单 ${w.id} 转交的报告：Agent ${ref.agentId}，轮次 ${ref.turnId}`, ref, { work_order: w.id }, page);
}

/**
 * 消息（dot_send）转交的报告（m2-spec 3.5）：报告记在 DotMail.forwardedReports 上，不在任务单上。调用方是收件方或发件方、
 * 转交过这一份的消息里取最近一条；workOrderId 写的是消息编号的，就用那条消息；写的是任务单编号的，挂在这张单上的消息优先。
 * 别人之间的消息看不到。
 */
function mailForwarding(ctx: ReadToolContext, ref: ReportRef, workOrderId: string | undefined): DotMail | null {
  const me = ctx.dot.id;
  const mine = (m: DotMail) => (m.toDotId === me || m.fromDotId === me) && hasRef(m.forwardedReports, ref);
  if (workOrderId !== undefined) {
    const named = ctx.store.get("dotMails", workOrderId);
    if (named && mine(named)) return named;
  }
  const mails = [...ctx.store.find("dotMails", { toDotId: me }), ...ctx.store.find("dotMails", { fromDotId: me })]
    .filter(mine)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return mails.find((m) => workOrderId !== undefined && m.workOrderId === workOrderId) ?? mails[0] ?? null;
}

function mailReportRead(ctx: ReadToolContext, m: DotMail, ref: ReportRef, page: number | undefined): Promise<string> {
  const attrs: Record<string, string> = { mail: m.id };
  if (m.workOrderId) attrs.work_order = m.workOrderId;
  return reportPages(ctx, `消息 ${m.id} 转交的报告：Agent ${ref.agentId}，轮次 ${ref.turnId}`, ref, attrs, page);
}

/** 调用方能看的任务单和看法（总 Dot 看哪张都行；专业 Dot 看自己办理的和它们引用的原单）。看不到的返回 null。 */
function viewableWorkOrder(ctx: ReadToolContext, workOrderId: string): { w: WorkOrder; view: WorkOrderView } | null {
  const w = ctx.store.get("workOrders", workOrderId);
  if (!w) return null;
  if (ctx.role === "chief" || w.dotId === ctx.dot.id) return { w, view: "full" };
  return isCitedOrigin(ctx, w.id) ? { w, view: "origin" } : null;
}

function workOrderNotFound(ctx: ReadToolContext, workOrderId: string): Error {
  return new Error(ctx.role === "chief" ? `找不到任务单 ${workOrderId}（用 work_order_list 查看）` : `找不到你的任务单 ${workOrderId}`);
}

/**
 * 带 forwardedReport 读转交的报告全文。转交有两条路（m2-spec 3.5）：任务单的更新（记在 WorkOrder.forwardedReports）
 * 和 dot_send（记在 DotMail.forwardedReports）。投递里写明了 workOrderId 填什么（core 的 forwardedReportText）：
 * 任务单转交的填那张单；消息转交的填消息挂的任务单，没挂单的填空串（消息编号也认）。
 * 所以先看带的那张单（能看、转交过这一份），没有再找调用方收发的消息。workOrderId 可以不带（总 Dot 写空串）：
 * 消息不一定挂任务单。都找不到时照原来的报错。
 */
async function forwardedRead(ctx: ReadToolContext, workOrderId: string | undefined, ref: ReportRef, page: number | undefined): Promise<string> {
  const found = workOrderId ? viewableWorkOrder(ctx, workOrderId) : null;
  if (found && hasRef(found.w.forwardedReports, ref)) return forwardedReportRead(ctx, found.w, ref, page);
  const mail = mailForwarding(ctx, ref, workOrderId);
  if (mail) return mailReportRead(ctx, mail, ref, page);
  if (!workOrderId) throw new Error(`没有找到转交给你的这份报告（${ref.agentId} 在 ${ref.turnId}）：任务单转交的请带上那张单的 workOrderId`);
  if (!found) throw workOrderNotFound(ctx, workOrderId);
  throw new Error(`任务单 ${found.w.id} 没有转交过 ${ref.agentId} 在 ${ref.turnId} 的报告（不带 forwardedReport 读这张单，能看到转交的报告清单）`);
}

/**
 * 总 Dot：必须带编号，能看任何一张（D-146、第 12 节第 10 题）。
 * 专业 Dot：不带编号列出在办的（M1）；带编号只能看自己办理的，和它们引用的原单（第 12 节第 28 题）。
 * 带 forwardedReport 时分页读那份报告的全文，否则分页读任务单全文；只有一页时和 M1 一样不带页脚。
 * 读报告要读文件，那时返回 Promise；其余同步返回。
 */
export function workOrderRead(ctx: ReadToolContext, p: WorkOrderReadParams): string | Promise<string> {
  ctx = { ...ctx, store: legacyView(ctx.store) };
  if (p.forwardedReport) return forwardedRead(ctx, p.workOrderId || undefined, p.forwardedReport, p.page);
  if (ctx.role === "chief") {
    if (!p.workOrderId) throw new Error("work_order_read 必须带 workOrderId；要列出任务单请用 work_order_list");
    const w = ctx.store.get("workOrders", p.workOrderId);
    if (!w) throw workOrderNotFound(ctx, p.workOrderId);
    return withPages(ctx.nonce, workOrderSegs(ctx, w, "full"), p.page);
  }
  if (!p.workOrderId) {
    const open = ctx.store.find("workOrders", { dotId: ctx.dot.id, status: WORK_ORDER_OPEN }, { orderBy: "createdAt" });
    if (open.length === 0) return "没有在办的任务单。";
    // 列表里每张单只放第一页；超过一页的写明怎么翻页，不悄悄截掉。
    return open
      .map((w) => {
        const { text, pages } = pageSegs(ctx.nonce, workOrderSegs(ctx, w, "full"), 1);
        return pages > 1 ? `${text}\n（这张单的全文共 ${pages} 页，后面的请用 work_order_read 带 workOrderId="${w.id}" 和 page=2 起翻页）` : text;
      })
      .join("\n\n");
  }
  const found = viewableWorkOrder(ctx, p.workOrderId);
  if (!found) throw workOrderNotFound(ctx, p.workOrderId);
  return withPages(ctx.nonce, workOrderSegs(ctx, found.w, found.view), p.page);
}

// ---------- work_order_list（总 Dot） ----------

/** 总 Dot 列出全部任务单的摘要（m2-spec 3.2，D-146）。不按状态筛时只列没结束的，另写已结束的有几张。 */
export function workOrderList(ctx: ReadToolContext, p: DotToolParams<"chief", "work_order_list">): string {
  ctx = { ...ctx, store: legacyView(ctx.store) };
  requireChief(ctx, "work_order_list");
  const where: Where<WorkOrder> = {};
  if (p.dotId !== undefined) where.dotId = p.dotId;
  if (p.status !== undefined) where.status = p.status;
  if (p.origin !== undefined) where.origin = p.origin;
  if (p.issuedByMe === true) where.issuerDotId = ctx.dot.id;
  // 不按状态筛时只读没结束的，已结束的只数个数（COUNT，不读出、不解析）：已结束的单会一直累积（D-03）。
  // 查询不带 orderBy，取出后按 (createdAt, 编号) 排，和原来 orderBy: "createdAt" 的次序一样：带上的话，
  // issuedByMe 时规划器会为了省掉排序改走 (issuer_dot_id, created_at) 索引，把这个总 Dot 全部的单读一遍。
  const rows = byCreated(ctx.store.find("workOrders", p.status === undefined ? { ...where, status: WORK_ORDER_OPEN } : where));
  const closed = p.status === undefined ? ctx.store.count("workOrders", { ...where, status: WORK_ORDER_TERMINAL }) : 0;
  const tail = closed > 0 ? `另有 ${closed} 张已经结束，用 status 筛选查看。` : "";
  if (rows.length === 0) return ["没有符合条件的任务单。", tail].filter((x) => x !== "").join("\n");
  const lines = rows.map((w) => {
    const origin = w.origin === "dot" ? (w.issuerDotId === ctx.dot.id ? "你下发" : `总 Dot ${dotLabel(ctx, w.issuerDotId)}下发`) : "用户交代";
    const extra = [`办理 ${dotLabel(ctx, w.dotId)}`, `来源 ${origin}`, `计划 ${planProgress(w)}`, `截止 ${w.deadline ?? "无"}`, `停滞计数 ${w.stall.count}`];
    if (w.blockedReason) extra.push("受阻");
    return `- ${w.id} [${w.status}] ${short(w.title)}（${extra.join("，")}）`;
  });
  return platformText([listCapped(lines, "张任务单"), tail].filter((x) => x !== "").join("\n"));
}

// ---------- dot_list、dot_status（总 Dot） ----------

/** 每个专业 Dot 的概况（m2-spec 3.2）。 */
export function dotList(ctx: ReadToolContext, _p: DotToolParams<"chief", "dot_list">): string {
  ctx = { ...ctx, store: legacyView(ctx.store) };
  requireChief(ctx, "dot_list");
  const dots = specialistDots(ctx);
  if (dots.length === 0) return "还没有专业 Dot。需要时用 dot_propose 建议用户新建。";
  const text = dots
    .map((d) => {
      const charter = firstLine(d.charter);
      const projs = d.projectIds.flatMap((id) => {
        const p = ctx.store.get("projects", id);
        return p ? [projectLabel(p)] : [];
      });
      const open = ctx.store.find("workOrders", { dotId: d.id, status: WORK_ORDER_OPEN });
      const fromUser = open.filter((w) => w.origin !== "dot").length;
      const fromMe = open.filter((w) => w.origin === "dot" && w.issuerDotId === ctx.dot.id).length;
      const running = ctx.store.count("agents", { dotId: d.id, status: AGENT_RUNNING });
      const sess = legacySession(ctx, d) ? LEGACY_SESSION_TEXT : "会话：新版";
      return [
        `- ${dotLabel(ctx, d.id)} [${dotStatusText(d)}]${charter ? `：${charter}` : ""}`,
        `  项目：${projs.length > 0 ? projs.join("、") : "没有绑定"}；在办任务单：用户交代的 ${fromUser} 张，你下发的 ${fromMe} 张；在跑的 Agent ${running} 个；${sess}`,
      ].join("\n");
    })
    .join("\n");
  return platformText(text);
}

/** 一个专业 Dot 的状态（m2-spec 3.2）：暂停原因、上下文用量、在办任务单和计划进度、Agent 摘要、待处理请求数、最近一轮。 */
export function dotStatus(ctx: ReadToolContext, p: DotToolParams<"chief", "dot_status">): string {
  ctx = { ...ctx, store: legacyView(ctx.store) };
  requireChief(ctx, "dot_status");
  const { store } = ctx;
  const d = store.get("dots", p.dotId);
  if (!d || roleOf(d) !== "specialist") throw new Error(`${p.dotId} 不是专业 Dot（名册用 dot_list 查看）`);
  const lines = [`专业 Dot ${dotLabel(ctx, d.id)}：${dotStatusText(d)}${d.rotating ? "，正在换会话" : ""}`];
  const sess = d.currentSessionId ? store.get("dotSessions", d.currentSessionId) : null;
  const used = sess?.lastContextTokens ?? null;
  // 外部大脑的 Dot 没有 API 模型（m5-spec 2.1），窗口由 A 块另给。
  const win = d.model?.contextWindow ?? null;
  const pct = used !== null && win ? `，约 ${Math.round((used / win) * 100)}%` : "";
  lines.push(`上下文用量：${used === null ? "未知" : `${used} token`}${win ? `，窗口 ${win}` : ""}${pct}`);
  lines.push(legacySession(ctx, d) ? LEGACY_SESSION_TEXT : "会话：新版");
  // dot_turns(dot_id, started_at, dot_turn_id) 索引（004）：只读最后一条，不扫全部 Dot 的轮次。
  const last = store.find("dotTurns", { dotId: d.id }, { orderBy: "startedAt", desc: true, limit: 1 })[0];
  lines.push(last ? `最近一轮：${last.startedAt} 开始，${last.endedAt ? `${last.endedAt} 结束` : "还没结束"}` : "最近一轮：还没有跑过");

  const open = store.find("workOrders", { dotId: d.id, status: WORK_ORDER_OPEN }, { orderBy: "createdAt" });
  lines.push("", `在办的任务单（${open.length} 张）：`);
  if (open.length === 0) lines.push("没有。");
  for (const w of open) {
    const origin = w.origin === "dot" ? (w.issuerDotId === ctx.dot.id ? "你下发" : "总 Dot 下发") : "用户交代";
    const steps = w.plan.length > 0 ? `，步骤 ${w.plan.map((s) => `${s.id} ${s.status}`).join("、")}` : "";
    lines.push(`- ${w.id} [${w.status}] ${short(w.title)}（${origin}，计划 ${planProgress(w)}${steps}，停滞计数 ${w.stall.count}，受阻：${w.blockedReason ? "是" : "否"}）`);
  }

  const agents = store.find("agents", { dotId: d.id, status: AGENT_NOT_ARCHIVED }, { orderBy: "createdAt" });
  const counts = new Map<string, number>();
  for (const a of agents) counts.set(a.status, (counts.get(a.status) ?? 0) + 1);
  const summary = [...counts.entries()].map(([s, n]) => `${s} ${n}`).join("、");
  lines.push("", `Agent（没归档的 ${agents.length} 个${summary ? `：${summary}` : ""}）：`);
  if (agents.length === 0) lines.push("没有。");
  const shown = agents.slice(0, 50);
  for (const a of shown) lines.push(`- ${a.id} [${a.status}] ${short(a.title)}（${agentOrderLabel(a)}，已跑 ${a.turnCount} 轮）`);
  if (agents.length > shown.length) lines.push(`（其余 ${agents.length - shown.length} 个用 agent_list 查看）`);

  const agentIds = new Set(agents.map((a) => a.id));
  const reqs = store.find("requests", { status: "pending" }).filter((r) => r.dotId === d.id || (r.agentId !== null && agentIds.has(r.agentId)));
  const kinds = new Map<string, number>();
  for (const r of reqs) kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + 1);
  lines.push("", `待处理的请求：${reqs.length} 个${reqs.length > 0 ? `（${[...kinds.entries()].map(([k, n]) => `${k} ${n}`).join("、")}）` : ""}`);
  return platformText(lines.join("\n"));
}

/**
 * dot_status 里一个 Agent 挂在哪张单上。"未挂任务单"只给交接过来、还没登记进任务单的（core 的 isUntrackedAgent，
 * 和状态板、agent_list、巡检摘要一样写"交接过来、未挂任务单"）；Dot 没挂单就派的、M1 留下的写中性的"没有任务单"。
 */
function agentOrderLabel(a: Agent): string {
  if (a.workOrderId) return `任务单 ${a.workOrderId}`;
  return isUntrackedAgent(a) ? "交接过来、未挂任务单" : "没有任务单";
}

// ---------- info_read（两种 Dot） ----------

/** 没用 submit_result 交回时，结果前面那句说明（D-137）。和 core 投递 info_result 时写的同一句。 */
const NOT_SUBMITTED_NOTE = "（它没有用 submit_result 交回，下面是它最后一条回复）";

function infoHeader(t: InfoTask, fromFile: boolean): string {
  const u = t.usage;
  const lines = [
    `信息搜集 ${t.id}（${t.mode}，${t.status}${t.workOrderId ? `，任务单 ${t.workOrderId}` : ""}）`,
    `问题：${oneLine(t.question, 300)}`,
    `用量：模型请求 ${u.modelRequests} 次，工具调用 ${u.toolCalls} 次，抓取 ${u.pagesFetched} 页，读入 ${u.charsRead} 字，花费 $${u.costUsd.toFixed(4)}`,
  ];
  if (t.failure) lines.push(`没有正常结束：${t.failure.kind}`);
  if (!t.result && !fromFile) lines.push("这次没有结果。");
  else {
    if (t.status !== "completed") lines.push("下面是部分结果。");
    // 结果文件和 formatInfoResult 都不写这一句，不管全文从哪里来，都在这里写一次。
    if (t.result && !t.result.submitted) lines.push(NOT_SUBMITTED_NOTE);
  }
  return lines.join("\n");
}

interface InfoFullText {
  text: string | null;
  /** 全文来自运行器写的结果文件（没截过）。 */
  fromFile: boolean;
  /** 平台的说明：文件读不出来；退回任务记录里存的结果时，它截没截过、比投递的那份多什么。 */
  note: string | null;
}

/**
 * 读不到结果文件、退回任务记录里存的结果（InfoTask.result）时，truncated 的说明（D 块的 core、net 两节）：
 * 存的是运行器交回的结果，不是投递给 Dot 的那份。投递时按 resultMaxChars 截短的，决策函数在存的结果上记 truncated，
 * 存的仍是全文；运行器只在结果超过存储上限（infoResultStoreMax，默认 20 万字）时才截短再交回，也记 truncated。
 * 两种都记同一个标记：渲染出来超过 resultMaxChars 的，投递时一定截过，存的时候可能也截过；没超过的只能是存的时候截的。
 * 因为任务单结束而停下的不投递（core 的 deliverOutcome，m2-spec 2.4）：那时的 truncated 也只能是存的时候截的。
 */
function storedResultNote(t: InfoTask, text: string): string {
  const deliverMax = t.limits.resultMaxChars;
  const storeMax = infoResultStoreMax(deliverMax);
  if (text.length > deliverMax && t.stopRequestedBy !== "work_order") {
    return `（没有找到结果全文的文件，下面是任务记录里存的结果：投递给你的那份按 ${deliverMax} 字截过，这里没有按它截；结果超过 ${storeMax} 字的存储上限时，超出的部分存的时候就截掉了）`;
  }
  return `（没有找到结果全文的文件，下面是任务记录里存的结果：结果超过了 ${storeMax} 字的存储上限，存的时候已经截掉了超出的部分）`;
}

/** 结果全文：先读运行器写的结果文件（没截过的），读不到再用任务记录里存的 InfoTask.result（运行器交回的，见 storedResultNote）。 */
async function infoFullText(ctx: ReadToolContext, t: InfoTask): Promise<InfoFullText> {
  const notes: string[] = [];
  if (ctx.readInfoResult) {
    try {
      const file = await ctx.readInfoResult(t.id);
      // 运行器没有结果时也会写一个空文件：当作没有。
      if (file !== null && file.trim() !== "") return { text: file, fromFile: true, note: null };
    } catch (err) {
      notes.push(`（结果全文的文件读不出来：${oneLine(err instanceof Error ? err.message : String(err), 200)}）`);
    }
  }
  if (!t.result) return { text: null, fromFile: false, note: notes.length > 0 ? notes.join("") : null };
  const text = formatInfoResult(t.result);
  if (t.result.truncated) notes.push(storedResultNote(t, text));
  return { text, fromFile: false, note: notes.length > 0 ? notes.join("") : null };
}

/**
 * 分页读信息搜集结果的全文，每页约 3 万字（m2-spec 4.5，第 12 节第 29 题）。只能看自己发起的、已经结束的。
 * 全文优先读运行器写的结果文件，读不到用 formatInfoResult(task.result)（和结果文件同一种写法；存的是运行器交回的结果，
 * 不是投递时截短的那份）。
 * 结果是信息搜集 Agent 写的，标 source=agent；失败原因可能是外部返回的文字，标 source=external（3.5"来源标注"）。
 * 任务的说明和失败原因只放在第 1 页。
 */
export async function infoRead(ctx: ReadToolContext, p: DotToolParams<"specialist", "info_read">): Promise<string> {
  ctx = { ...ctx, store: legacyView(ctx.store) };
  const t = ctx.store.get("infoTasks", p.infoTaskId);
  if (!t || t.dotId !== ctx.dot.id) throw new Error(`找不到你的信息搜集任务 ${p.infoTaskId}（只能看你发起的）`);
  if (!INFO_TASK_TERMINAL.includes(t.status)) throw new Error(`信息搜集任务 ${t.id} 还没结束（${t.status}），结束后结果会作为投递送回`);
  const attrs: Record<string, string> = { info: t.id, mode: t.mode };
  if (t.workOrderId) attrs.work_order = t.workOrderId;
  const full = await infoFullText(ctx, t);
  const page = p.page ?? 1;
  const pages = full.text === null ? 1 : Math.max(1, Math.ceil(full.text.length / PAGE_CHARS));
  if (page > pages) throw new Error(`只有 ${pages} 页，没有第 ${page} 页`);
  const segs: Seg[] = [];
  if (page === 1) {
    const header = infoHeader(t, full.fromFile);
    segs.push({ text: full.note ? `${header}\n${full.note}` : header });
    if (t.failure?.message) segs.push({ text: clip(t.failure.message, 1000), item: { source: "external", kind: "info_failure", attrs: { info: t.id } } });
  } else {
    segs.push({ text: `信息搜集 ${t.id} 的结果（接上一页）` });
  }
  if (full.text !== null) segs.push({ text: pageOf(full.text, page, PAGE_CHARS).text, item: { source: "agent", kind: "info_result", attrs } });
  const out = segs.map((s) => renderSeg(ctx.nonce, s, s.text)).join("\n");
  if (pages <= 1) return out;
  const footer = page < pages ? `（第 ${page}/${pages} 页，下一页请带 page=${page + 1}）` : `（第 ${page}/${pages} 页，已经是最后一页）`;
  return `${out}\n${footer}`;
}

// ---------- workspace_read ----------

export async function workspaceRead(ctx: ReadToolContext, p: DotToolParams<"specialist", "workspace_read">): Promise<string> {
  const ws = ctx.store.get("workspaces", p.workspaceId);
  if (!ws || !visibleWorkspace(ctx, ws)) throw new Error(`找不到工作区 ${p.workspaceId}（只能看你绑定的项目中仍可见的工作区）`);
  if (ws.status === "removed" || ws.status === "removing") throw new Error(`工作区 ${ws.id} 已经删除`);
  const text = await ctx.workspaceRead(ws, p);
  const current = ctx.store.get("workspaces", ws.id);
  if (!current || current.workOrderId !== ws.workOrderId || !visibleWorkspace(ctx, current))
    throw new Error("工作区归属已变化，请重新核对");
  return wrapToolContent(ctx.nonce, "external", `workspace_${p.op}`, { workspace: ws.id, ...(p.path ? { path: escapeEnvelope(p.path) } : {}) }, text);
}

// ---------- 记忆（m3-spec 5.2、5.4） ----------

/** memory_search 默认返回几条（m3-spec 5.2）；参数的 zod 定义里已经限了最多 20。 */
export const MEMORY_SEARCH_DEFAULT_LIMIT = 10;
/** 用了逐条扫描时 memory_search 末尾的说明（m3-spec 5.2）。 */
export const MEMORY_SCAN_NOTE = "有不到三个字的词，按逐条扫描找的";
/** dot_memory_index 末尾那句（m3-spec 5.4）。 */
export const MEMORY_INDEX_READ_ONLY_NOTE = "这是只读的。要它记住或改什么，用 dot_send 告诉它";

const ORIGIN_LABEL: Record<MemoryOrigin, string> = {
  user: "用户",
  self: "自己总结",
  agent: "Agent",
  dot: "其他 Dot",
  external: "外部内容",
};

const AUTHOR_LABEL = { dot: "Dot", user: "用户" } as const;

/** 本地时间，到分钟：`2026-11-17 09:12`（照 memory_view 的样例）。 */
function minuteOf(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : localTimeWithOffset(ms).slice(0, 16).replace("T", " ");
}

/** 调用方自己的一条记忆（删掉的也算）。不存在 not_found 的说法，别人的说"不是你的"（m3-spec 5.2 的拒绝）。 */
function ownMemory(ctx: ReadToolContext, memoryId: string): Memory {
  const m = ctx.store.get("memories", memoryId);
  if (!m) throw new Error(`记忆 ${memoryId} 不存在`);
  if (m.dotId !== ctx.dot.id) throw new Error("这条记忆不是你的");
  return m;
}

/**
 * 读自己一条记忆的全文（m3-spec 5.2"返回的格式"）：包成 source=dot kind=memory、from_dot 是自己的条目，
 * 正文照 source=dot 的规矩转义（renderItem）。删掉的照样能看，开头写"（已删除）"。
 * 使用次数由 DotRuntime 在这一轮结束时提交（4.6），这里只读。
 */
export function memoryView(ctx: ReadToolContext, p: DotToolParams<"specialist", "memory_view">): string {
  const m = ownMemory(ctx, p.memoryId);
  const origin = `${ORIGIN_LABEL[m.origin]}${m.originRef ? `（${m.originRef}）` : ""}`;
  const head = [
    `类型：${m.type}`,
    `标题：${m.title}`,
    `描述：${m.description}`,
    `来源：${origin}`,
    `创建：${minuteOf(m.createdAt)}（${AUTHOR_LABEL[m.createdBy]}）  更新：${minuteOf(m.updatedAt)}（${AUTHOR_LABEL[m.updatedBy]}）  第 ${m.rev} 版`,
  ];
  if (m.status === "deleted") head.push("（已删除）");
  const text = `${head.join("\n")}\n\n${m.body}`;
  return wrapToolContent(ctx.nonce, "dot", "memory", { memory: m.id, from_dot: ctx.dot.id, origin: m.origin }, text);
}

/**
 * 在自己的 live 记忆里搜索（m3-spec 4.2、5.2）：ReadStore.searchMemories 定办法（fts / scan）和片段（已转义）。
 * 每条两行：索引行（和记忆索引同一个格式化函数），下一行缩进两格是片段。搜索不算使用（4.6）。
 */
export function memorySearch(ctx: ReadToolContext, p: DotToolParams<"specialist", "memory_search">): string {
  const limit = p.limit ?? MEMORY_SEARCH_DEFAULT_LIMIT;
  const r = ctx.store.searchMemories(ctx.dot.id, p.query, { ...(p.type !== undefined ? { type: p.type } : {}), limit });
  // 只认自己的、没删的：实现照说不会给别的，这里再挡一次（只能看自己的由平台强制，5.7）。
  const hits = r.hits.filter((h) => h.memory.dotId === ctx.dot.id && h.memory.status === "live").slice(0, limit);
  const note = r.method === "scan" ? `\n（${MEMORY_SCAN_NOTE}）` : "";
  if (hits.length === 0) return platformText(`没有找到${note}`);
  const lines = [`找到 ${hits.length} 条：`];
  for (const h of hits) lines.push(formatMemoryLine(h.memory), `  ${h.snippet}`);
  return platformText(lines.join("\n") + note);
}

/**
 * 总 Dot 只读查看一个专业 Dot 现在的记忆索引（m3-spec 5.4）：buildMemoryIndex，不是它上下文里那一份。
 * 包成 source=dot kind=memory_index from_dot=<那个 Dot>，末尾一句"这是只读的"。总 Dot 读不到全文（D-64 第 2 点）。
 */
export function dotMemoryIndex(ctx: ReadToolContext, p: DotToolParams<"chief", "dot_memory_index">): string {
  requireChief(ctx, "dot_memory_index");
  const d = ctx.store.get("dots", p.dotId);
  if (!d) throw new Error(`Dot ${p.dotId} 不存在（名册用 dot_list 查看）`);
  if (roleOf(d) !== "specialist") throw new Error(`${p.dotId} 不是专业 Dot（名册用 dot_list 查看）`);
  const idx = buildMemoryIndex(ctx.store, d.id, ctx.store.settings());
  return `${wrapToolContent(ctx.nonce, "dot", "memory_index", { from_dot: d.id }, idx.text)}\n${MEMORY_INDEX_READ_ONLY_NOTE}`;
}

// ---------- 分派 ----------

/**
 * 按名字分派查询工具：按调用方的身份查表、解析参数（m2-spec 3.1、3.2）。DotRuntime 的 runRead 可以直接转调它，
 * 两种身份共用一个入口。这个身份没有的工具、改状态的工具报"没有工具"。
 */
export async function runReadTool(ctx: ReadToolContext, name: string, raw: unknown): Promise<string> {
  const role = ctx.role;
  if (!isDotTool(role, name) || isMutatingTool(name)) throw new Error(`没有工具 ${name}`);
  switch (name) {
    case "capabilities":
      return capabilities(ctx, parseToolParams(role, name, raw));
    case "agent_list":
      return agentList(ctx, parseToolParams(role, name, raw));
    case "work_order_read":
      return workOrderRead(ctx, parseToolParams(role, name, raw));
    case "info_read":
      return infoRead(ctx, parseToolParams(role, name, raw));
    case "agent_read":
      return agentRead(ctx, parseToolParams("specialist", name, raw));
    case "workspace_read":
      return workspaceRead(ctx, parseToolParams("specialist", name, raw));
    case "work_order_list":
      return workOrderList(ctx, parseToolParams("chief", name, raw));
    case "dot_list":
      return dotList(ctx, parseToolParams("chief", name, raw));
    case "dot_status":
      return dotStatus(ctx, parseToolParams("chief", name, raw));
    case "memory_view":
      return memoryView(ctx, parseToolParams(role, name, raw));
    case "memory_search":
      return memorySearch(ctx, parseToolParams(role, name, raw));
    case "dot_memory_index":
      return dotMemoryIndex(ctx, parseToolParams("chief", name, raw));
    case "skill_list":
    case "skill_read":
    case "model_candidates":
    case "workflow_read":
      return runPlatformReadTool(ctx, name, raw);
    default:
      throw new Error(`没有工具 ${name}`);
  }
}
