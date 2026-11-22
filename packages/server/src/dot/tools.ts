// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 的工具（m1-spec 3.5、3.6，m2-spec 3.2）：改状态的工具提交一条命令，等提交完成后返回结果；查询类工具读读模型。
// 工具按身份分两张表（contracts 的 DOT_TOOLS），这里只管"工具 → 命令"的映射；身份核对在决策函数里（m2-spec 3.2"平台怎么强制"）。
import {
  DOT_TOOLS,
  isDotToolOf,
  type CommandBody,
  type DotRole,
  type DotSession,
  type DotToolName,
  type DotToolParams,
  type ForwardReportInput,
  type WorkOrderRefs,
} from "@opendots/contracts";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { escapeEnvelope } from "@opendots/core";
import type { z } from "zod";
import { SECRET_PLACEHOLDER, scanSecrets } from "../info/scan.ts";
import { secretPlaceholder } from "../secrets/redact.ts";

/** 提交命令的工具。两种身份的都在这里：会话的工具集里只有这个身份的，execTool 之前已经按身份查过表（m2-spec 3.1）。 */
export const MUTATING_TOOLS = [
  // 专业 Dot
  "agent_spawn",
  "agent_send",
  "agent_stop",
  "agent_answer",
  "workspace_request",
  "work_order_open",
  "work_order_update",
  "plan_update",
  "branch_merge",
  // 两种都有
  "ask_user",
  "dot_send",
  "info_search",
  // 总 Dot（m2-spec 3.2）
  "work_order_create",
  "work_order_cancel",
  "dot_propose",
  // 里程碑 3（m3-spec 5.2、5.4）：记忆的三个写入工具两种 Dot 都有，user_profile_update 只有总 Dot 有
  "memory_create",
  "memory_update",
  "memory_delete",
  "user_profile_update",
  // 里程碑 5（m5-spec 7.3）：两种 Dot 都有
  "schedule_request",
  "workflow_propose",
  "workflow_advance",
  "workflow_cancel",
] as const satisfies readonly DotToolName[];
export type MutatingTool = (typeof MUTATING_TOOLS)[number];

/**
 * 没有新变化时可以直接回"没有变化"的查询工具（D-140）。M1 的三个加上里程碑 2 的查询工具（m2-spec 3.2）。
 * 总 Dot 查的是别人的对象，它的变化计数由 manager.ts 按它能看到的范围推进（3.2"总 Dot 的缓存失效"）。
 * capabilities 不在里面：账号、Codex 探测、设置的变化不经过 noteChange。
 */
export const MEMO_TOOLS: readonly DotToolName[] = [
  "agent_list",
  "agent_read",
  "work_order_read",
  "work_order_list",
  "dot_list",
  "dot_status",
  "info_read",
  // 里程碑 3（m3-spec 5.2 最后一条）：这个 Dot 的记忆有新事件时失效；dot_memory_index 在任何专业 Dot 的记忆事件上失效（manager.ts）。
  "memory_view",
  "memory_search",
  "dot_memory_index",
];

export const NO_CHANGE_TEXT = "没有变化，请结束这一轮，有新进展平台会唤醒你";

export function isMutatingTool(name: string): name is MutatingTool {
  return (MUTATING_TOOLS as readonly string[]).includes(name);
}

/**
 * 改动类工具提交的命令种类 → 工具名（commandOf 的反查）。一个工具可能提交两种命令（agent_answer 的回答和撤销、
 * schedule_request 的申请和撤销），一种命令只来自一个工具。中断后补说明（m5-spec 2.10）按库里的命令回执写"哪个工具"时用。
 */
const COMMAND_TOOL: Readonly<Record<string, MutatingTool>> = {
  "agent.spawn": "agent_spawn",
  "agent.message.send": "agent_send",
  "agent.stop": "agent_stop",
  "request.respond": "agent_answer",
  "request.cancel": "agent_answer",
  "workspace.request": "workspace_request",
  "work_order.open": "work_order_open",
  "work_order.update": "work_order_update",
  "plan.update": "plan_update",
  "branch.merge": "branch_merge",
  "dot.ask_user": "ask_user",
  "dot.mail.send": "dot_send",
  "info.start": "info_search",
  "work_order.create": "work_order_create",
  "work_order.cancel": "work_order_cancel",
  "dot.propose": "dot_propose",
  "memory.create": "memory_create",
  "memory.update": "memory_update",
  "memory.delete": "memory_delete",
  "user_profile.update": "user_profile_update",
  "schedule.request": "schedule_request",
  "schedule.cancel": "schedule_request",
  "workflow.propose": "workflow_propose",
  "workflow.advance": "workflow_advance",
  "workflow.cancel": "workflow_cancel",
};

/** 命令种类是哪个改动类工具提交的；不是 Dot 工具提交的种类返回 null。 */
export function toolOfCommandType(commandType: string): MutatingTool | null {
  return Object.hasOwn(COMMAND_TOOL, commandType) ? COMMAND_TOOL[commandType]! : null;
}

/** 这个身份有没有这个工具（m2-spec 3.1）。 */
export function isDotTool<R extends DotRole>(role: R, name: string): name is DotToolName<R> {
  return isDotToolOf(role, name);
}

/**
 * 用 zod 再校验一遍参数（pi 已按 JSON Schema 校验过），拿到有类型的参数。按调用方的身份查工具表（m2-spec 3.1）。
 * 第 0 步：M1 留下的会话（toolsetVersion 1）也按里程碑 2 的表解析，新参数都是可选的，旧的调法照样能过（3.6）。
 */
export function parseToolParams<R extends DotRole, N extends DotToolName<R>>(role: R, name: N, raw: unknown): DotToolParams<R, N> {
  const table = DOT_TOOLS[role] as Record<string, { parameters: z.ZodType } | undefined>;
  const def = Object.hasOwn(table, name) ? table[name] : undefined;
  if (!def) throw new Error(`没有工具 ${name}`);
  const r = def.parameters.safeParse(raw ?? {});
  if (!r.success) {
    const hint = PARAM_HINTS[`${role}:${name}`];
    throw new Error(`参数不对：${r.error.issues.map((i) => `${i.path.join(".") || "(根)"} ${i.message}`).join("；")}${hint ? `。${hint}` : ""}`);
  }
  return r.data as DotToolParams<R, N>;
}

/** 参数不对时附在后面的提示：一类操作只有一种调法（D-57 第 1 条），指给模型该用哪个工具。 */
const PARAM_HINTS: Readonly<Record<string, string>> = {
  // m2-spec 3.2、第 12 节第 10 题：总 Dot 的 work_order_read 必须带编号，列表用 work_order_list。
  "chief:work_order_read": "work_order_read 必须带 workOrderId；要列出任务单请用 work_order_list",
};

// ---------- 空串等于没写（work_order_update 的工具说明） ----------
// 模型常把可选参数写成空串：里程碑 2 的新参数和 work_order_update 的文字参数，空串（只有空白的也算）一律当没写，
// 免得"rejectReason 只在拒绝时写""交回结果时请带上 result"这类拒绝。blockedReason 例外：写空串照样传下去，
// 决策函数把它和 null 一样当作清掉受阻（core 的 work_order.update）。

function isBlank(s: string | undefined | null): boolean {
  return s === undefined || s === null || s.trim() === "";
}

/** 可选的文字参数：空串当没写，返回 undefined。 */
function optText(s: string | undefined): string | undefined {
  return isBlank(s) ? undefined : s;
}

/** 可选的编号、去重键之类：空串当没写，返回 null。 */
function optId(s: string | undefined): string | null {
  return isBlank(s) ? null : s!;
}

/** 文字列表去掉空串。 */
function nonBlank(list: readonly string[] | undefined): string[] {
  return (list ?? []).filter((s) => !isBlank(s));
}

/**
 * 待决策问题：去掉空串。写了、但全是空串的当没写（undefined）；写的就是空数组的照样是空数组（清掉上次的问题）。
 */
function decisionsOf(list: readonly string[] | undefined): string[] | undefined {
  if (list === undefined) return undefined;
  const out = nonBlank(list);
  return out.length === 0 && list.length > 0 ? undefined : out;
}

/** 工具的引用参数（每项可选）补成命令要的完整结构（WorkOrderRefs 每项都有默认空数组）。空串去掉。 */
function refsOf(r: { branches?: string[]; commits?: string[]; paths?: string[]; agentIds?: string[] } | undefined): WorkOrderRefs {
  return { branches: nonBlank(r?.branches), commits: nonBlank(r?.commits), paths: nonBlank(r?.paths), agentIds: nonBlank(r?.agentIds) };
}

/** 转交的报告：turnId 没写（或写了空串）就不带，由决策函数取最近一份有汇报的轮次（m2-spec 3.2）。 */
function forwardsOf(list: { agentId: string; turnId?: string | undefined }[] | undefined): ForwardReportInput[] {
  return (list ?? []).map((f) => (!isBlank(f.turnId) ? { agentId: f.agentId, turnId: f.turnId! } : { agentId: f.agentId }));
}

// ---------- 联网问题的清理（m2-spec 4.2） ----------

/**
 * web 模式的问题会作为搜索词发出去：提交 info.start 之前先换掉已知的密钥值（vault.redactText，由调用方给），
 * 再按内容扫描常见的密钥格式（info 块的 scanSecrets）。命令本身会进事件和回执，所以必须在提交前做（4.2）。
 * core 拿不到密钥值，做不了这一步。
 */
export function cleanWebQuestion(question: string, redactText?: (text: string) => string): string {
  return scanSecrets(redactText ? redactText(question) : question);
}

export interface ToolCommandOptions {
  /** 已知密钥值换成占位符（vault.redactText）。没给时只做内容扫描。 */
  redactText?: (text: string) => string;
}

/** 一条工具调用解析出的命令，和提交前按内容隐去的疑似密钥个数（m3-spec 3.7，写进工具结果）。 */
export interface PreparedToolCommand {
  body: CommandBody;
  /** cleanText 的内容扫描换成"[已隐去：疑似密钥]"的处数。只有记忆和用户档案的工具清理，其他工具为 0。 */
  redactions: number;
  /** cleanText 的第一步（vault.redactText）把已存的密钥值换成 ‹secret:名字› 的处数。同上，其他工具为 0。 */
  knownSecrets: number;
}

/** vault 占位符 ‹secret:名字› 的开头，数已知密钥值换了几处用。 */
const KNOWN_SECRET_PREFIX = secretPlaceholder("").slice(0, -1);

function countOf(text: string, needle: string): number {
  let n = 0;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) n++;
  return n;
}

/**
 * 改状态的工具对应的命令（m1-spec 3.6、m2-spec 3.2）。dotId 是调用方自己：决策函数用命令编号认准调用方，
 * 载荷里的 dotId 必须和它一致（callerDot）。同名工具在两种身份下参数一样的（ask_user、dot_send、info_search）
 * 是同一份定义，按哪张表解析都一样；只在一种身份下有的，按那张表解析。
 */
export function toolCommand(name: MutatingTool, dotId: string, raw: unknown, opts: ToolCommandOptions = {}): CommandBody {
  return prepareToolCommand(name, dotId, raw, opts).body;
}

/**
 * 同 toolCommand，另外数出隐去了几处疑似密钥（m3-spec 3.7、5.2）：记忆的标题、描述、正文、理由和用户档案的正文、理由
 * 提交前先过 cleanText（已知密钥值换成占位符，再按内容扫描 PEM 块和常见令牌格式）。记忆会进系统提示词，凭据绝不该进去；
 * 理由会进 git 提交说明。命令本身会进事件，所以必须在提交前做，core 拿不到密钥值。
 * 重启补结果时（runtime 的 fillMissingToolResults）按原来的参数再算一遍：内容扫描是确定的，个数一样；已知密钥值的个数取决于当时 vault 里的值，
 * 期间改过密钥的话可能和当初不同（只影响结果里那句话，存下的内容以当初提交的命令为准）。
 */
export function prepareToolCommand(name: MutatingTool, dotId: string, raw: unknown, opts: ToolCommandOptions = {}): PreparedToolCommand {
  let redactions = 0;
  let knownSecrets = 0;
  const redact = opts.redactText ?? ((t: string) => t);
  // 就是 cleanText（先 redact 再 scanSecrets），拆开两步是为了两种替换分开数（m3-spec 3.7"换了几处写进工具结果"）。
  // 已知密钥值的替换按新增的 ‹secret: 个数数；redactText 换了但认不出占位符的（调用方给的别的写法）至少算 1 处。
  const clean = (text: string): string => {
    const known = redact(text);
    if (known !== text) knownSecrets += Math.max(1, countOf(known, KNOWN_SECRET_PREFIX) - countOf(text, KNOWN_SECRET_PREFIX));
    const out = scanSecrets(known);
    if (out !== known) redactions += Math.max(0, countOf(out, SECRET_PLACEHOLDER) - countOf(known, SECRET_PLACEHOLDER));
    return out;
  };
  const cleanOpt = (text: string | undefined): string | undefined => (text === undefined ? undefined : clean(text));
  const body = commandOf(name, dotId, raw, opts, clean, cleanOpt);
  return { body, redactions, knownSecrets };
}

function commandOf(
  name: MutatingTool,
  dotId: string,
  raw: unknown,
  opts: ToolCommandOptions,
  clean: (text: string) => string,
  cleanOpt: (text: string | undefined) => string | undefined,
): CommandBody {
  switch (name) {
    case "agent_spawn": {
      const p = parseToolParams("specialist", name, raw);
      // agent 参数（工具集第 4 版，m4-spec 8.1）：按名字选外部智能体；没写、写空串都当没写，用设置里的默认条目。
      const runtimeName = optText(p.agent);
      return {
        type: "agent.spawn",
        payload: {
          dotId,
          workOrderId: p.workOrderId ?? null,
          workspaceId: p.workspaceId,
          ...(p.target ? { target: p.target } : {}),
          title: p.title,
          brief: p.brief,
          preset: p.preset,
          network: p.network ?? false,
          model: p.model ?? null,
          reasoningEffort: p.reasoningEffort ?? null,
          changeScope: p.changeScope ?? null,
          allowSharedWrite: p.allowSharedWrite ?? false,
          dedupeKey: p.dedupeKey ?? null,
          ...(runtimeName !== undefined ? { runtimeName } : {}),
          ...(p.workflowId !== undefined ? { workflowId: p.workflowId } : {}),
          ...(p.workflowOperationId !== undefined ? { workflowOperationId: p.workflowOperationId } : {}),
        },
      };
    }
    case "agent_send": {
      const p = parseToolParams("specialist", name, raw);
      return { type: "agent.message.send", payload: { agentId: p.agentId, text: p.text, mode: p.mode ?? "queue", from: "dot", ...(p.workflowId !== undefined ? { workflowId: p.workflowId } : {}), ...(p.workflowOperationId !== undefined ? { workflowOperationId: p.workflowOperationId } : {}) } };
    }
    case "workflow_propose":
      return { type: "workflow.propose", payload: { ...parseToolParams("specialist", name, raw), dotId } };
    case "workflow_advance":
      return { type: "workflow.advance", payload: { ...parseToolParams("specialist", name, raw), dotId } };
    case "workflow_cancel":
      return { type: "workflow.cancel", payload: { ...parseToolParams("specialist", name, raw), dotId } };
    case "agent_stop": {
      const p = parseToolParams("specialist", name, raw);
      return { type: "agent.stop", payload: { agentId: p.agentId, by: "dot", reason: p.reason ?? "" } };
    }
    case "agent_answer": {
      const p = parseToolParams("specialist", name, raw);
      if (p.cancel) return { type: "request.cancel", payload: { requestId: p.requestId, dotId } };
      if (p.answer === undefined || p.answer.trim() === "") throw new Error("需要 answer（回答内容），或者 cancel: true 撤销提问");
      return { type: "request.respond", payload: { requestId: p.requestId, by: "dot", optionId: null, text: p.answer } };
    }
    case "workspace_request": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "workspace.request",
        payload: {
          dotId,
          projectId: p.projectId,
          kind: p.kind,
          baseRef: p.baseRef ?? null,
          shortName: p.shortName ?? null,
          workOrderId: p.workOrderId ?? null,
          path: p.path ?? null,
          reason: p.reason ?? "",
        },
      };
    }
    case "work_order_open": {
      const p = parseToolParams("specialist", name, raw);
      const plan = (p.plan ?? []).map((s) => ({
        ...(s.id !== undefined ? { id: s.id } : {}),
        title: s.title,
        ...(s.dependsOn !== undefined ? { dependsOn: s.dependsOn } : {}),
        ...(s.notes !== undefined ? { notes: s.notes } : {}),
      }));
      return {
        type: "work_order.open",
        payload: {
          dotId,
          title: p.title,
          description: p.description ?? "",
          plan,
          adoptAgentIds: p.adoptAgentIds ?? [],
          // 花费预算（m5-spec 6.7，工具集第 5 版）：以前没传下去，Dot 设的预算丢了（场景 141 查出来的）。
          ...(p.budgetUsd !== undefined ? { budgetUsd: p.budgetUsd } : {}),
        },
      };
    }
    case "work_order_update": {
      const p = parseToolParams("specialist", name, raw);
      // 文字参数写空串等于没写（工具说明）：progress、inputRequired、result、rejectReason 空串都不带。
      const progress = optText(p.progress);
      const inputRequired = optText(p.inputRequired);
      const result = optText(p.result);
      const rejectReason = optText(p.rejectReason);
      const decisionsNeeded = decisionsOf(p.decisionsNeeded);
      return {
        type: "work_order.update",
        payload: {
          dotId,
          workOrderId: p.workOrderId,
          ...(p.status !== undefined ? { status: p.status } : {}),
          ...(progress !== undefined ? { progress } : {}),
          ...(inputRequired !== undefined ? { inputRequired } : {}),
          ...(result !== undefined ? { result } : {}),
          // 里程碑 2 的新参数（m2-spec 3.2）：没写的不带，旧会话按旧结构调用，命令和 M1 一样。
          ...(rejectReason !== undefined ? { rejectReason } : {}),
          // blockedReason 写 null 或空串是清掉，照样传下去（决策函数把空串当 null）。
          ...(p.blockedReason !== undefined ? { blockedReason: p.blockedReason } : {}),
          ...(decisionsNeeded !== undefined ? { decisionsNeeded } : {}),
          ...(p.refs !== undefined ? { refs: refsOf(p.refs) } : {}),
          ...(p.forwardReports !== undefined ? { forwardReports: forwardsOf(p.forwardReports) } : {}),
        },
      };
    }
    case "plan_update": {
      const p = parseToolParams("specialist", name, raw);
      const steps = p.steps.map((s) => ({
        ...(s.id !== undefined ? { id: s.id } : {}),
        title: s.title,
        ...(s.status !== undefined ? { status: s.status } : {}),
        ...(s.dependsOn !== undefined ? { dependsOn: s.dependsOn } : {}),
        ...(s.agentIds !== undefined ? { agentIds: s.agentIds } : {}),
        ...(s.notes !== undefined ? { notes: s.notes } : {}),
      }));
      return { type: "plan.update", payload: { dotId, workOrderId: p.workOrderId, steps } };
    }
    case "branch_merge": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "branch.merge",
        payload: {
          dotId,
          projectId: p.projectId,
          sourceBranch: p.sourceBranch,
          targetBranch: p.targetBranch ?? null,
          workOrderId: p.workOrderId ?? null,
        },
      };
    }
    case "ask_user": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "dot.ask_user",
        payload: { dotId, question: p.question, options: p.options ?? [], workOrderId: p.workOrderId ?? null },
      };
    }
    case "dot_send": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "dot.mail.send",
        payload: {
          dotId,
          toDotId: p.toDotId,
          kind: p.kind,
          title: p.title,
          body: p.body,
          workOrderId: optId(p.workOrderId),
          decisionsNeeded: nonBlank(p.decisionsNeeded),
          refs: refsOf(p.refs),
          forwardReports: forwardsOf(p.forwardReports),
          replyToMailId: optId(p.replyToMailId),
        },
      };
    }
    case "info_search": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "info.start",
        payload: {
          dotId,
          mode: p.mode,
          // web 模式的问题会发到外面：提交前换掉密钥（4.2）。local 模式的问题不出本机，原样交。
          question: p.mode === "web" ? cleanWebQuestion(p.question, opts.redactText) : p.question,
          workspaceIds: nonBlank(p.workspaceIds),
          paths: nonBlank(p.paths),
          workOrderId: optId(p.workOrderId),
          dedupeKey: optId(p.dedupeKey),
        },
      };
    }
    case "work_order_create": {
      const p = parseToolParams("chief", name, raw);
      return {
        type: "work_order.create",
        payload: {
          dotId,
          toDotId: p.toDotId,
          title: p.title,
          description: p.description,
          acceptanceCriteria: p.acceptanceCriteria,
          decisionsNeeded: nonBlank(p.decisionsNeeded),
          refs: refsOf(p.refs),
          deadline: optId(p.deadline),
          dedupeKey: optId(p.dedupeKey),
          basedOnWorkOrderId: optId(p.basedOnWorkOrderId),
          ...(p.budgetUsd !== undefined ? { budgetUsd: p.budgetUsd } : {}),
        },
      };
    }
    case "work_order_cancel": {
      const p = parseToolParams("chief", name, raw);
      // 总 Dot 取消它下发的单：by 固定为 dot，dotId 是调用方（m2-spec 3.2；actor=dot 时 by 必须是 dot）。
      return { type: "work_order.cancel", payload: { workOrderId: p.workOrderId, reason: p.reason, by: "dot", dotId } };
    }
    case "dot_propose": {
      const p = parseToolParams("chief", name, raw);
      return {
        type: "dot.propose",
        payload: { dotId, name: p.name, charter: p.charter, projectIds: nonBlank(p.projectIds), reason: p.reason },
      };
    }
    // ---- 里程碑 3：记忆和用户档案（m3-spec 5.2、5.4、5.6）。by 固定为 dot，不信参数；校验、上限、只能写自己的都在决策函数里 ----
    case "memory_create": {
      const p = parseToolParams("specialist", name, raw);
      return {
        type: "memory.create",
        payload: {
          dotId,
          type: p.type,
          title: clean(p.title),
          description: clean(p.description),
          body: clean(p.body),
          origin: p.origin ?? "self",
          originRef: optId(p.originRef),
          reason: clean(p.reason),
          by: "dot",
        },
      };
    }
    case "memory_update": {
      const p = parseToolParams("specialist", name, raw);
      // 可选的文字参数写空串等于没写（照 work_order_update）：改名、改描述、改正文都不会是空串。
      const title = cleanOpt(optText(p.title));
      const description = cleanOpt(optText(p.description));
      const body = cleanOpt(optText(p.body));
      const originRef = optText(p.originRef);
      return {
        type: "memory.update",
        payload: {
          memoryId: p.memoryId,
          ...(p.type !== undefined ? { type: p.type } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(p.origin !== undefined ? { origin: p.origin } : {}),
          ...(originRef !== undefined ? { originRef } : {}),
          reason: clean(p.reason),
          by: "dot",
        },
      };
    }
    case "memory_delete": {
      const p = parseToolParams("specialist", name, raw);
      return { type: "memory.delete", payload: { memoryId: p.memoryId, reason: clean(p.reason), by: "dot" } };
    }
    case "user_profile_update": {
      const p = parseToolParams("chief", name, raw);
      // 总 Dot 没有"确认档案"的例外，也不带 baseRev（m3-spec 5.3、5.4）。
      return { type: "user_profile.update", payload: { body: clean(p.body), reason: clean(p.reason), by: "dot" } };
    }
    // ---- 里程碑 5：定时任务的申请和撤销（m5-spec 7.3）。dotId 一律是调用方（D-63）；时间、时区、间隔、数量的核对在决策函数里（C 块） ----
    case "schedule_request": {
      // 两种身份是同一份定义，按专业 Dot 的表解析。
      const p = parseToolParams("specialist", name, raw);
      if (p.action === "cancel") {
        const scheduleId = optId(p.scheduleId);
        const requestId = optId(p.requestId);
        if ((scheduleId === null) === (requestId === null)) throw new Error(SCHEDULE_CANCEL_FORMAT);
        return {
          type: "schedule.cancel",
          payload: { dotId, ...(scheduleId !== null ? { scheduleId } : {}), ...(requestId !== null ? { requestId } : {}), reason: p.reason },
        };
      }
      if (isBlank(p.title) || isBlank(p.instruction) || !p.schedule) throw new Error(SCHEDULE_CREATE_FORMAT);
      const timezone = optText(p.timezone);
      return {
        type: "schedule.request",
        payload: {
          dotId,
          title: p.title!,
          instruction: p.instruction!,
          schedule: p.schedule,
          ...(timezone !== undefined ? { timezone } : {}),
          catchUp: p.catchUp ?? "once",
          reason: p.reason,
        },
      };
    }
  }
}

/** schedule_request 缺参数时的拒绝（m5-spec 7.3"写明正确格式"）。 */
const SCHEDULE_CREATE_FORMAT =
  "action=create 要给 title、instruction、schedule。schedule 三种写法：{kind: \"once\", at: \"2026-12-01T09:00\"}、" +
  "{kind: \"interval\", everyMinutes: 120}、{kind: \"daily\", times: [\"09:00\"], weekdays: [1, 2, 3, 4, 5]}";
const SCHEDULE_CANCEL_FORMAT = "action=cancel 要给 scheduleId（sch_ 开头）或 requestId（req_ 开头），只给一个";

// ---------- 改状态工具的结果文字 ----------

/**
 * 入库前换掉了密钥时，工具结果末尾加的话（m3-spec 3.7、5.2）。n 是内容扫描隐去的疑似密钥（句子照 5.2 原文），
 * known 是已存的密钥值换成 vault 占位符的处数（5.2 没写这一句，3.7 要求换了几处都写进结果，这里补一句同样格式的）。
 */
export function redactionNote(n: number, known = 0): string {
  const parts: string[] = [];
  if (n > 0) parts.push(`正文里有 ${n} 处疑似密钥，已换成${SECRET_PLACEHOLDER}。`);
  if (known > 0) parts.push(`正文里有 ${known} 处已存的密钥值，已换成${secretPlaceholder("名字")}。`);
  return parts.join("");
}

function field(result: unknown, key: string): unknown {
  return result !== null && typeof result === "object" ? (result as Record<string, unknown>)[key] : undefined;
}

function strField(result: unknown, key: string): string | null {
  const v = field(result, key);
  return typeof v === "string" && v !== "" ? v : null;
}

function revField(result: unknown): number | null {
  const v = field(result, "rev");
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}

/**
 * 命令被接受时给 Dot 的工具结果文字。实时执行和重启补结果（3.10 第 2 步）用同一个写法。
 * 记忆和用户档案的四个工具照 m3-spec 5.2、5.4 写成一句话，编号和版本取决策函数的结果（`{ memoryId, rev }`、`{ rev }`），
 * memory_update、memory_delete 的编号没在结果里时取命令里的；redactions、knownSecrets 是 prepareToolCommand 数出的两种替换的处数。
 * 结果里认不出编号的（决策函数的结果和约定的不一样），退回 formatCommandResult 的 JSON，信息不丢。
 * 其他工具照旧是结果的 JSON。
 */
export function toolResultText(name: string, result: unknown, body: CommandBody | null, redactions = 0, knownSecrets = 0): string {
  const note = redactionNote(redactions, knownSecrets);
  const payloadId = body && (body.type === "memory.update" || body.type === "memory.delete") ? body.payload.memoryId : null;
  const memoryId = strField(result, "memoryId") ?? payloadId;
  const rev = revField(result);
  const version = rev !== null ? `（第 ${rev} 版）` : "";
  let text: string | null = null;
  switch (name) {
    case "memory_create":
      if (memoryId) text = `已存为 ${memoryId}${version}。记忆索引在会话中途不刷新，下次压缩时并入。`;
      break;
    case "memory_update":
      if (memoryId) text = `已更新 ${memoryId}${version}。`;
      break;
    case "memory_delete":
      if (memoryId) text = `已删除 ${memoryId}。用户可以在网页上恢复。`;
      break;
    case "user_profile_update":
      text = `已更新用户档案${version}。其他 Dot 会在下一批收到新版；用户会收到通知，可以撤销。`;
      break;
    default:
      break;
  }
  if (text === null) return formatCommandResult(result) + (note ? `\n${note}` : "");
  return escapeEnvelope(text + note);
}

/**
 * 命令被接受时给 Dot 的工具结果。实时执行和重启补结果（3.10 第 2 步）用同一个写法。
 * 结果里的文字可能回显 Dot 写的参数或别人写的名字（比如收件方暂停时 note 里的 Dot 名字）：每个字符串先转义信封标记
 * （m1-spec 3.3，`<<od:` → `<\<od:`），再序列化。不在序列化之后整段替换：那样会在 JSON 字符串里留下 `\<`，JSON 就不合法了。
 */
export function formatCommandResult(result: unknown): string {
  return JSON.stringify(escapeStrings(result ?? { ok: true }));
}

/** 递归转义所有字符串（对象的键也转义）。带 toJSON 的（比如 Date）先照 JSON.stringify 的规则转成它序列化的值。 */
function escapeStrings(v: unknown): unknown {
  if (v !== null && typeof v === "object" && typeof (v as { toJSON?: unknown }).toJSON === "function") v = (v as { toJSON: () => unknown }).toJSON();
  if (typeof v === "string") return escapeEnvelope(v);
  if (Array.isArray(v)) return v.map(escapeStrings);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [escapeEnvelope(k), escapeStrings(x)]));
  }
  return v;
}

/**
 * 进工具结果的出错文字（命令被拒绝的理由、参数解析错误、查询工具的出错）：转义信封标记。
 * 这些文字常回显 Dot 自己写的参数（编号、名字、标题），不转义的话 Dot 能借它在工具结果里种一条伪造的 source=user 条目。
 */
export function toolErrorText(message: string): string {
  return escapeEnvelope(message);
}

/** 执行一次工具调用：由 DotRuntime 提供。返回给模型的文字；出错直接抛。 */
export type ToolExecutor = (name: string, toolCallId: string, params: unknown, signal: AbortSignal | undefined) => Promise<string>;

/** 按会话里存下的工具集（名字、说明、JSON Schema）生成 pi 的工具。前缀保持不变（D-118）。 */
export function buildAgentTools(defs: DotSession["tools"], exec: ToolExecutor): AgentTool<any>[] {
  return defs.map((d) => ({
    name: d.name,
    label: d.name,
    description: d.description,
    parameters: (d.parameters ?? { type: "object", properties: {} }) as object,
    async execute(toolCallId: string, params: unknown, signal?: AbortSignal) {
      const text = await exec(d.name, toolCallId, params, signal);
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  }));
}
