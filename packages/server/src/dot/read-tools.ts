// SPDX-License-Identifier: GPL-3.0-or-later
// 查询类工具（m1-spec 3.5）：capabilities、agent_list、agent_read、work_order_read、workspace_read。
// 只读读模型；Agent 写的内容和外部内容用信封包起来（3.3）；不返回源码（D-99、D-107、D-147）。
import { Buffer } from "node:buffer";
import {
  AGENT_HOLDS_SLOT,
  DEFAULT_DOC_RULES,
  WORK_ORDER_TERMINAL,
  type Agent,
  type Dot,
  type DotRole,
  type DotToolParams,
  type Item,
  type WorkOrder,
  type Workspace,
} from "@opendots/contracts";
import { wrapToolContent } from "@opendots/core";
import type { ReadStore } from "../types.ts";
import { isDocPath, sourceFilesRead } from "./glob.ts";

/** 每页最多约 3 万字（3.5）。 */
export const PAGE_CHARS = 30_000;

export interface ReadToolContext {
  store: ReadStore;
  dot: Dot;
  /** 调用方的身份（m2-spec 3.2 第 3 层）：查询工具按它决定能看多少。由 DotRuntime 从 dot.role 填。 */
  role: DotRole;
  nonce: string;
  nowMs: number;
  workspaceRead(ws: Workspace, params: DotToolParams<"specialist", "workspace_read">): Promise<string>;
  docDiff(agent: Agent, path: string): Promise<string>;
  readTextFile(path: string): Promise<string>;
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

function pageFooter(kind: string, next: number | null): string {
  return next === null ? "（已经是最后一页）" : `（还有更多，下一页请带 cursor="${encodeCursor({ k: kind, o: next })}"）`;
}

function pageText(text: string, offset: number): { body: string; next: number | null } {
  const end = Math.min(text.length, offset + PAGE_CHARS);
  return { body: text.slice(offset, end), next: end < text.length ? end : null };
}

// ---------- 归属检查 ----------

function boundProjectIds(dot: Dot): Set<string> {
  return new Set(dot.projectIds);
}

function ownAgent(ctx: ReadToolContext, agentId: string): Agent {
  const a = ctx.store.get("agents", agentId);
  if (!a || a.dotId !== ctx.dot.id) throw new Error(`找不到你的 Agent ${agentId}（只能看自己派出的 Agent）`);
  return a;
}

function docRulesForAgent(ctx: ReadToolContext, a: Agent): string[] {
  const ws = ctx.store.get("workspaces", a.workspaceId);
  const p = ws ? ctx.store.get("projects", ws.projectId) : null;
  return p?.docRules ?? DEFAULT_DOC_RULES;
}

// ---------- capabilities ----------

function holdsSlot(a: Agent): boolean {
  if (!AGENT_HOLDS_SLOT.includes(a.status)) return false;
  return !(a.status === "stopping" && a.stopping?.timedOut);
}

export function capabilities(ctx: ReadToolContext, p: DotToolParams<"specialist", "capabilities">): string {
  const { store, dot } = ctx;
  const s = store.settings();
  const sys = store.system();
  const q = p.query?.trim().toLowerCase() ?? "";
  const lines: string[] = [];
  const codex = sys?.codex;
  const login = codex?.loggedIn === true ? "已登录" : codex?.loggedIn === false ? "未登录" : "登录状态未知";
  lines.push(`外部智能体：codex（版本 ${codex?.version ?? "未知"}，${login}${codex?.message ? `，${codex.message}` : ""}）`);
  lines.push(`模型：默认 ${s.codex.defaultModel ?? "Codex 自己的默认模型"}；agent_spawn 的 model 参数可以指定其他 Codex 模型`);
  const models = codex?.models ?? [];
  lines.push(models.length > 0 ? `可选模型：${models.join("、")}` : "可选模型：还没有读到 Codex 的模型列表");
  const used = store.find("agents", {}).filter(holdsSlot).length;
  lines.push(`并发名额：上限 ${s.maxConcurrentAgents}，占用 ${used}，剩余 ${Math.max(0, s.maxConcurrentAgents - used)}（名额满了新 Agent 会排队）`);
  const accounts = store.find("accounts", {});
  for (const acc of accounts) {
    const limited = acc.limitedUntil !== null && Date.parse(acc.limitedUntil) > ctx.nowMs;
    lines.push(`账号 ${acc.label}（${acc.id}）：${limited ? `受限，预计 ${acc.limitedUntil} 恢复` : "可用"}`);
  }
  lines.push(`你的权限上限：${dot.permissionCeiling}`);
  lines.push("", "绑定的项目和工作区：");
  let shown = 0;
  for (const pid of dot.projectIds) {
    const proj = store.get("projects", pid);
    if (!proj) continue;
    const wss = store
      .find("workspaces", { projectId: pid }, { orderBy: "createdAt" })
      .filter((w) => w.kind !== "merge_temp" && w.status !== "removed" && w.status !== "removing");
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
  return lines.join("\n");
}

// ---------- agent_list ----------

export function agentList(ctx: ReadToolContext, p: DotToolParams<"specialist", "agent_list">): string {
  const rows = ctx.store
    .find("agents", { dotId: ctx.dot.id }, { orderBy: "createdAt" })
    .filter((a) => (p.workOrderId === undefined || a.workOrderId === p.workOrderId))
    .filter((a) => (p.status === undefined ? a.status !== "archived" : a.status === p.status));
  if (rows.length === 0) return "没有符合条件的 Agent。";
  return rows
    .map((a) => {
      const extra: string[] = [`工作区 ${a.workspaceId}`, a.preset];
      if (a.workOrderId) extra.push(`任务单 ${a.workOrderId}`);
      if (a.queuedReason) extra.push(`排队原因 ${a.queuedReason}`);
      if (a.limited?.resumeAt) extra.push(`预计 ${a.limited.resumeAt} 恢复`);
      if (a.failReason) extra.push(`失败原因：${oneLine(a.failReason, 120)}`);
      extra.push(`已跑 ${a.turnCount} 轮`);
      return `- ${a.id} [${a.status}] ${oneLine(a.title, 120)}（${extra.join("，")}）`;
    })
    .join("\n");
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

async function renderReport(ctx: ReadToolContext, a: Agent, turnId: string | undefined): Promise<string> {
  const turns = ctx.store.find("agentTurns", { agentId: a.id }, { orderBy: "ordinal", desc: true });
  const turn = turnId ? turns.find((t) => t.id === turnId) : turns.find((t) => t.report !== null || t.reportFile !== null);
  if (!turn) throw new Error(turnId ? `${a.id} 没有轮次 ${turnId}` : `${a.id} 还没有交过汇报`);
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
  const a = ownAgent(ctx, p.agentId);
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
      page = pageText((await ctx.docDiff(a, p.path)) || "（没有改动）", start ?? 0);
      break;
    }
    case "report":
      page = pageText(await renderReport(ctx, a, p.turnId), start ?? 0);
      break;
  }
  if (p.what === "doc_diff" && p.path) attrs.path = p.path;
  return `${wrapToolContent(ctx.nonce, source, p.what, attrs, page.body)}\n${pageFooter(kind, page.next)}`;
}

// ---------- work_order_read ----------

function renderWorkOrder(w: WorkOrder): string {
  const lines = [`${w.id} [${w.status}] ${w.title}`];
  if (w.description) lines.push(`说明：${w.description}`);
  if (w.progress) lines.push(`进度：${w.progress}`);
  if (w.inputRequired) lines.push(`需要补充：${w.inputRequired}`);
  if (w.result) lines.push(`结果：${w.result}`);
  if (w.plan.length === 0) lines.push("计划：还没有");
  else lines.push("计划：");
  for (const s of w.plan) {
    const extra: string[] = [];
    if (s.dependsOn.length > 0) extra.push(`依赖 ${s.dependsOn.join("、")}`);
    if (s.agentIds.length > 0) extra.push(`Agent ${s.agentIds.join("、")}`);
    if (s.notes) extra.push(`备注：${oneLine(s.notes, 300)}`);
    lines.push(`- ${s.id} [${s.status}] ${s.title}${extra.length > 0 ? `（${extra.join("，")}）` : ""}`);
  }
  return lines.join("\n");
}

export function workOrderRead(ctx: ReadToolContext, p: DotToolParams<"specialist", "work_order_read">): string {
  if (p.workOrderId) {
    const w = ctx.store.get("workOrders", p.workOrderId);
    if (!w || w.dotId !== ctx.dot.id) throw new Error(`找不到你的任务单 ${p.workOrderId}`);
    return renderWorkOrder(w);
  }
  const open = ctx.store
    .find("workOrders", { dotId: ctx.dot.id }, { orderBy: "createdAt" })
    .filter((w) => !WORK_ORDER_TERMINAL.includes(w.status));
  if (open.length === 0) return "没有在办的任务单。";
  return open.map(renderWorkOrder).join("\n\n");
}

// ---------- workspace_read ----------

export async function workspaceRead(ctx: ReadToolContext, p: DotToolParams<"specialist", "workspace_read">): Promise<string> {
  const ws = ctx.store.get("workspaces", p.workspaceId);
  if (!ws || !boundProjectIds(ctx.dot).has(ws.projectId)) throw new Error(`找不到工作区 ${p.workspaceId}（只能看你绑定的项目的工作区）`);
  if (ws.status === "removed" || ws.status === "removing") throw new Error(`工作区 ${ws.id} 已经删除`);
  const text = await ctx.workspaceRead(ws, p);
  return wrapToolContent(ctx.nonce, "external", `workspace_${p.op}`, { workspace: ws.id, ...(p.path ? { path: p.path } : {}) }, text);
}
