// SPDX-License-Identifier: GPL-3.0-or-later
// 请求的回复和撤销（2.3 请求、4.9、D-44、D-45、D-155）。
import { AGENT_HOLDS_WRITE_LOCK, BuiltinSuggestionAction, accountIdFor, type Agent, type Request } from "@opendots/contracts";
import { queueProbe } from "./runtime.ts";
import { respondWorkflowApproval } from "./workflow.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { escapeEnvelope } from "../envelope.ts";
import { workspaceOrderProblem } from "../managed-context.ts";
import { workspacePathKey } from "../workspace-path.ts";
import { staleSpawnReason, userActedOnAgent } from "./agent.ts";
import { newRequest, accountLimited, callerDot, clip, deliver, deliverToAgentDot, must, oneLine, reject, requireOwnedBy, requireRole, setAgent, writeLockFree } from "./helpers.ts";
import { respondInfoApproval } from "./info.ts";
import { respondScheduleRequest } from "./scheduled-task.ts";
import { answerFormatText, formatAnswers, parseAnswers, questionsOf } from "./questions.ts";
import { stopAgent } from "./lifecycle.ts";
import { markUserActedInPause } from "./platform.ts";
import { reinitWorkspace } from "./workspace.ts";
import { projectMachineId } from "./machine.ts";
import { hostWriteBlockers } from "../host-write.ts";

type H = Pick<HandlerMap, "request.respond" | "request.cancel" | "builtin.suggest">;

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

/** Check that the native tool approval stays within the agent's existing permissions.
 * Shell command text is deliberately never used as a safety classifier. */
function safeRestrictedPermission(d: Draft, a: Agent, r: Request, optionId: string): boolean {
  const raw = record(r.nativeParams);
  if (!raw) return false;
  const options = Array.isArray(raw.options) ? raw.options.map(record).filter((o) => o !== null) : [];
  const selected = options.find((o) => o.optionId === optionId);
  const once = selected?.kind !== undefined ? selected.kind === "allow_once" : ["allow", "allow-once", "allow_once", "accept"].includes(optionId);
  if (!once) return false;
  if (["suggestions", "permissionUpdates", "updatedPermissions"].some((k) => Array.isArray(raw[k]) && (raw[k] as unknown[]).length > 0)) return false;
  if (["grantRoot", "grantRoots", "writeRoots", "writableRoots", "additionalWriteRoots", "sandboxPolicy", "permissionMode", "permissions"].some((k) => raw[k] !== undefined && raw[k] !== null)) return false;
  if (typeof raw.blockedPath === "string" && raw.blockedPath.trim()) return false;
  const reportTool = `mcp__${a.reportServerName}__submit_report`;
  const data = record(r.data);
  const itemNativeId = data?.itemNativeId;
  const item = typeof itemNativeId === "string" ? d.find("items", { agentId: a.id, nativeId: itemNativeId }).find((it) => it.turnId === r.turnId) : null;
  if (item?.type === "command") return false;
  if (item?.type === "file_change") {
    // The Antigravity adapter stamps this only after classifying the file operation
    // and checking all canonical targets against the workspace write roots.
    return a.driver === "antigravity" && r.nativeMethod === "antigravity/tool_approval" && selected?.kind === "allow_once" &&
      raw.opendotsWorkspaceWrite === true && data?.grantsNetwork === false &&
      a.executionKind === "workspace" && a.machineId === null && a.workspaceId !== null && a.preset === "ask" &&
      a.sessionLoaded && a.currentTurnId === r.turnId && a.generation === r.generation &&
      AGENT_HOLDS_WRITE_LOCK.includes(a.status) && writeLockFree(d, a) && hostWriteBlockers(d, a).length === 0;
  }
  if (raw.toolName === reportTool) return true;
  if (item?.tool?.server === a.reportServerName && item.tool.name === "submit_report") return true;
  if (r.nativeMethod === "antigravity/tool_approval") {
    const call = record(raw.toolCall);
    return a.driver === "antigravity" && selected?.kind === "allow_once" && data?.grantsNetwork === false &&
      ["read", "search", "think"].includes(typeof call?.kind === "string" ? call.kind : "");
  }
  if (r.nativeMethod === "session/request_permission") {
    const call = record(raw.toolCall);
    return ["read", "search", "think"].includes(typeof call?.kind === "string" ? call.kind : "");
  }
  return r.nativeMethod === "can_use_tool" && ["Read", "Grep", "Glob", "LS"].includes(typeof raw.toolName === "string" ? raw.toolName : "");
}

/** 人工与独立审核共用同一份原生权限边界检查。 */
export function validateAgentApproval(d: Draft, a: Agent, r: Request, optionId: string): void {
  if (a.driver === "builtin") {
    // 内置轻量助手的工具批准由平台在 ToolHost 层强校验并单次绑定（D-358、spec 6.3）。
    // 无系统沙箱时严格禁止"本会话都允许"；只接受平台声明的 builtin/tool_approval 协议选项。
    const raw = record(r.nativeParams);
    const options = Array.isArray(raw?.options) ? raw.options.map(record).filter((o) => o !== null) : [];
    const selected = options.find((o) => o.optionId === optionId);
    const kind = typeof selected?.kind === "string" ? selected.kind : undefined;
    const denied = kind?.startsWith("reject_") || /^(deny|denied|reject|rejected|decline|declined|cancel|abort)([-_:].*)?$/i.test(optionId);
    if (!denied) {
      const sandboxed = raw?.sandboxed === true;
      const allowSession = kind === "allow_always" || /^(allow[_-]?session|allow[_-]?always)$/i.test(optionId);
      if (r.nativeMethod !== "builtin/tool_approval") {
        reject("forbidden", "轻量助手只接受平台生成的工具批准请求");
      }
      if (allowSession && !sandboxed) {
        reject("forbidden", "没有系统沙箱时不能使用“本会话都允许”，请逐条批准或拒绝");
      }
      const allowOnce = kind === "allow_once" || optionId === "allow_once";
      if (!allowOnce && !(allowSession && sandboxed)) {
        reject("forbidden", "不支持的轻量助手批准选项");
      }
    }
  } else if (a.driver !== "codex" && a.preset !== "full_access") {
    // Native permission grants may leave the configured writable roots. These
    // drivers cannot quiesce and atomically upgrade a running shared lease.
    const raw = r.nativeParams as { options?: { optionId?: string; kind?: string }[] } | null;
    const kind = Array.isArray(raw?.options) ? raw.options.find((o) => o.optionId === optionId)?.kind : undefined;
    const denied = kind?.startsWith("reject_") || /^(deny|denied|reject|rejected|decline|declined|cancel|abort)([-_:].*)?$/i.test(optionId);
    if (!denied && !safeRestrictedPermission(d, a, r, optionId)) reject("forbidden", "此请求未能证明只读且不扩大写入权限；请拒绝本次请求，需要任意命令或更宽写入范围时另建完全访问 Agent");
  }
}

function answerText(r: Request, optionId: string | null, text: string | null): string {
  if (text) return text;
  return r.options.find((o) => o.id === optionId)?.label ?? optionId ?? "";
}

function replyToDot(d: Draft, r: Request, text: string): void {
  if (!r.dotId) return;
  deliver(d, {
    dotId: r.dotId,
    kind: "user_reply",
    source: "user",
    // 正文由平台拼成，会引用 Dot 写的提问、路径：整段转义（3.3、D-135）。
    text: escapeEnvelope(text),
    attrs: { request: r.id, ...(r.agentId ? { agent: r.agentId } : {}) },
    agentId: r.agentId,
  });
}

function resolvePlatform(d: Draft, r: Request, response: unknown): Request {
  return d.put("requests", { ...r, status: "resolved", response: response as Request["response"], answeredBy: "user", answeredAt: d.now, resolvedAt: d.now });
}

function decision(optionId: string | null, text: string | null): "approve" | "reject" {
  const v = (optionId ?? text ?? "").trim().toLowerCase();
  if (v === "approve") return "approve";
  if (v === "reject") return "reject";
  reject("bad_request", "请选择 approve 或 reject");
}

/** 平台自己的请求（2.3）：受理就是送达，直接 resolved。 */
function respondPlatform(d: Draft, r: Request, optionId: string | null, text: string | null): void {
  const data = (r.data ?? {}) as Record<string, unknown>;
  switch (r.kind) {
    case "workflow_approval":
      respondWorkflowApproval(d, r, optionId, text);
      return;
    case "builtin_suggestion": {
      if (optionId !== "dismiss" && optionId !== "apply") reject("bad_request", "请选择处理建议或忽略");
      const action = BuiltinSuggestionAction.parse(data.action);
      if (optionId === "apply") {
        if (action.type === "none") reject("bad_request", "这条建议只有说明");
        must(d, "agentRuntimes", action.runtimeId, "运行时条目");
        if (action.type === "reprobe") queueProbe(d, action.runtimeId);
      }
      resolvePlatform(d, r, { optionId, text });
      return;
    }
    case "dot_question": {
      const ans = answerText(r, optionId, text);
      if (!ans) reject("bad_request", "回答不能为空");
      resolvePlatform(d, r, { optionId, text });
      replyToDot(d, r, `你回答了提问「${clip(r.body, 300)}」：\n${ans}`);
      return;
    }
    case "workspace_request": {
      const dec = decision(optionId, null);
      resolvePlatform(d, r, { decision: dec, note: text });
      if (dec === "approve") {
        // 升级前遗留的申请可能仍是 pending，不能沿用已撤回的范围。
        const dot = must(d, "dots", r.dotId ?? "", "Dot");
        const projectId = String(data.projectId);
        if (!dot.projectIds.includes(projectId)) reject("forbidden", "项目已不属于申请人");
        const workOrderId = data.workOrderId ?? null;
        if (workOrderId !== null) {
          if (typeof workOrderId !== "string") reject("forbidden", "目录申请缺少有效任务单");
          const wo = d.get("workOrders", workOrderId);
          if (!wo || wo.managed || wo.dotId !== dot.id || ["submitted", "rejected", "canceled"].includes(wo.status))
            reject("forbidden", "目录申请对应的任务单已失效");
        }
        // 这个目录已经是一个在用的工作区（比如项目目录本身）：直接告诉 Dot 用它。
        // 里程碑 7（m7-spec 12.5）：按机器找，别的机器上的同一个路径不是同一个目录。项目或它的机器不在了就拒绝，不回落本机。
        const machineId = projectMachineId(d, projectId);
        const path = String(data.path);
        const resolve = machineId === null ? d.ctx.localDirectory : undefined;
        const key = workspacePathKey(path, machineId);
        const actual = resolve ? resolve(path) : path;
        if (!key || !actual || workspacePathKey(actual, machineId) !== key)
          reject("forbidden", "请核对实际目录并用它的绝对路径重新申请");
        // Check every matching record. Old instances can already have registered
        // aliases; taking the first match could return the wrong approval or lock.
        const matches = d.find("workspaces", { machineId }).filter(w => {
          if (w.status === "removed") return false;
          if (workspacePathKey(w.path, machineId) === key) return true;
          const previous = resolve?.(w.path);
          return previous && workspacePathKey(previous, machineId) === key;
        });
        const same = matches[0];
        if (matches.length > 1 || (same && (same.status === "removing" || same.kind === "merge_temp" ||
            same.projectId !== projectId || workspaceOrderProblem(d, same.id, workOrderId, dot.id))))
          reject("forbidden", "目录与申请的项目或任务单不匹配");
        if (same) {
          d.put("requests", { ...d.get("requests", r.id)!, data: { ...data, workspaceId: same.id } });
          replyToDot(d, r, `你批准了使用目录 ${String(data.path)}。它已经是工作区 ${same.id}，直接用它。${text ? `\n说明：${text}` : ""}`);
          return;
        }
        const wsId = d.newId("workspace");
        d.put("workspaces", {
          id: wsId,
          projectId,
          path: actual,
          kind: "existing_dir",
          status: "ready",
          branch: null,
          baseRef: null,
          shortName: null,
          workOrderId,
          mergeId: null,
          initFailReason: null,
          initCheckRunId: null,
          artifacts: [],
          createdAt: d.now,
          updatedAt: d.now,
          // 冗余，从项目来（m7-spec 12.3）。
          machineId,
        });
        d.put("requests", { ...d.get("requests", r.id)!, data: { ...data, workspaceId: wsId } });
        replyToDot(d, r, `你批准了使用目录 ${String(data.path)}，工作区编号 ${wsId}。${text ? `\n说明：${text}` : ""}`);
      } else {
        replyToDot(d, r, `你拒绝了使用目录 ${String(data.path)}。${text ? `\n说明：${text}` : ""}`);
      }
      return;
    }
    case "spawn_approval": {
      const dec = decision(optionId, null);
      resolvePlatform(d, r, { decision: dec, note: text });
      const a = r.agentId ? d.get("agents", r.agentId) : null;
      if (dec === "approve") {
        const pending = a && a.status === "queued" && a.spawnApprovalRequestId === r.id ? a : null;
        // 等批准期间条目停用、删了，档位不再支持，或者 Dot 的上限收紧了：不启动，转为 failed，告诉 Dot 原因。
        const stale = pending ? staleSpawnReason(d, pending) : null;
        if (pending && stale) {
          const next = setAgent(d, pending.id, { spawnApprovalRequestId: null, status: "failed", failReason: `${stale}，没有启动`, pendingIntent: null, queuedAt: null });
          replyToDot(d, r, `你批准了派出 Agent「${oneLine(String(data.title ?? pending.title), 120)}」。${text ? `\n说明：${text}` : ""}`);
          deliverToAgentDot(d, next, "agent_error", "platform", escapeEnvelope(`Agent「${oneLine(pending.title, 120)}」（${pending.id}）没有启动：${stale}。它已转为 failed，要的话重新派一个。`));
          return;
        }
        if (pending) setAgent(d, pending.id, { spawnApprovalRequestId: null, queuedReason: null });
        replyToDot(d, r, `你批准了派出 Agent「${oneLine(String(data.title ?? a?.title ?? ""), 120)}」。${text ? `\n说明：${text}` : ""}`);
      } else {
        if (a && a.status === "queued") {
          setAgent(d, a.id, { spawnApprovalRequestId: null });
          stopAgent(d, a.id, { by: "user", reason: "派活未获批准", silent: true });
        }
        replyToDot(d, r, `你没有批准派出 Agent「${oneLine(String(data.title ?? a?.title ?? ""), 120)}」，它已停止。${text ? `\n说明：${text}` : ""}`);
      }
      return;
    }
    case "command_config_approval": {
      const dec = decision(optionId, null);
      resolvePlatform(d, r, { decision: dec, note: text });
      const cfg = must(d, "commandConfigs", String(data.commandConfigId), "命令");
      if (cfg.status !== "proposed") return;
      if (dec === "reject") {
        d.update("commandConfigs", cfg.id, { status: "rejected" });
        return;
      }
      d.update("commandConfigs", cfg.id, { status: "approved" });
      const replaces = (data.replaces as string | null) ?? null;
      if (replaces) {
        const old = d.get("commandConfigs", replaces);
        if (old && old.status === "approved") d.update("commandConfigs", old.id, { status: "superseded", supersededBy: cfg.id });
      }
      // 初始化命令改过并重新批准：初始化失败的工作区重新初始化（2.3）。
      if (cfg.kind === "init") {
        for (const ws of d.find("workspaces", { projectId: cfg.projectId, status: "init_failed" })) {
          if (ws.kind === "worktree") reinitWorkspace(d, ws.id);
        }
      }
      return;
    }
    // 里程碑 2：总 Dot 建议新建 Dot（A 块，m2-spec 3.2）、联网信息搜集要你批准（D 块，m2-spec 4.2）。
    case "dot_proposal": {
      // 总 Dot 的建议（m2-spec 3.2）："按建议创建"走带 proposalRequestId 的 dot.create，这里只处理"不建"。
      if (optionId !== "decline") reject("bad_request", "按建议创建请提交带 proposalRequestId 的 dot.create；不建请选 decline");
      const reason = text?.trim() ?? "";
      resolvePlatform(d, r, { decision: "decline", reason: reason || null });
      const name = typeof data.name === "string" ? data.name : "";
      // 理由是你写的，以 source=user 投给总 Dot；replyToDot 整段转义（引用了总 Dot 写的名字）。
      replyToDot(d, r, `你建议新建的 Dot「${oneLine(name, 60)}」，用户决定不建。${reason ? `理由：\n${reason}` : "没有写理由。"}`);
      return;
    }
    case "info_approval":
      respondInfoApproval(d, r, optionId, text);
      return;
    // 里程碑 5：Dot 申请定时任务（m5-spec 7.3）。批准走带 fromRequestId 的 schedule.create，拒绝走这里；逻辑在 C 块的 scheduled-task.ts。
    case "schedule_request":
      respondScheduleRequest(d, r, optionId, text);
      return;
    default:
      reject("bad_request", "这种请求不能这样回复");
  }
}

/**
 * 一次问几个问题的提问（m4-spec 5.7）：回答按 q0、q1… 编号分开。给了 answers 的用它（没给 text 的拼成一段存档）；
 * 没给的，回 Agent 那边正在等的回调（live）时从 text 里按"q0: …"拆开，有问题没回答、编号不对的拒绝并写明格式，
 * 好让 Dot 重答。用新消息回答的照旧整段发过去。只有一个问题的（和数不出问题的）照旧：answers 为 null。
 */
function splitAnswers(
  r: Request,
  p: { text: string | null; answers?: Partial<Record<string, string>> | undefined },
  live: boolean,
): { text: string | null; answers: Record<string, string> | null } {
  const qs = questionsOf(r);
  const given = p.answers;
  if (qs.length <= 1) {
    if (given === undefined) return { text: p.text, answers: null };
    const extra = Object.keys(given).filter((k) => k !== "q0");
    if (extra.length > 0) reject("bad_request", `这个提问只有一个问题，没有 ${extra.join("、")}`);
    return { text: p.text ?? given.q0 ?? null, answers: null };
  }
  const named = (missing: readonly number[]) => missing.map((i) => `q${i}（${oneLine(qs[i]!, 80)}）`).join("、");
  if (given !== undefined) {
    const out = Object.keys(given).filter((k) => Number(k.slice(1)) >= qs.length);
    if (out.length > 0) reject("bad_request", `这个提问只有 ${qs.length} 个问题，没有 ${out.join("、")}`);
    const answers: Record<string, string> = {};
    const missing: number[] = [];
    for (let i = 0; i < qs.length; i++) {
      const v = given[`q${i}`]?.trim();
      if (v) answers[`q${i}`] = v;
      else missing.push(i);
    }
    if (missing.length > 0) reject("bad_request", `还没有回答 ${named(missing)}：每个问题都要回答`);
    return { text: p.text ?? formatAnswers(answers, qs.length), answers };
  }
  if (!live) return { text: p.text, answers: null };
  if (!p.text) reject("bad_request", `回答不能为空。${answerFormatText(qs.length)}`);
  const parsed = parseAnswers(p.text, qs.length);
  if (parsed.missing.length > 0 || parsed.invalid.length > 0) {
    const why = [
      parsed.missing.length > 0 ? `没有回答 ${named(parsed.missing)}` : null,
      parsed.invalid.length > 0 ? `编号 ${parsed.invalid.join("、")} 不对（超出了问题个数，或者写了两遍）` : null,
    ].filter(Boolean);
    reject("bad_request", `${why.join("；")}。${answerFormatText(qs.length)}`);
  }
  return { text: p.text, answers: parsed.answers };
}

function wakeLimitedIfFree(d: Draft, a: Agent): void {
  if (a.status === "limited" && !accountLimited(d, accountIdFor(a.runtimeId))) setAgent(d, a.id, { status: "idle", limited: null });
}

export const requestHandlers: H = {
  "builtin.suggest"(d, cmd) {
    if (cmd.actor !== "mcp") reject("forbidden", "建议只能由平台工具提交");
    const p = cmd.body.payload;
    const a = must(d, "agents", p.agentId, "Agent");
    if (a.driver !== "builtin" || a.generation !== p.generation || !["running", "waiting_user"].includes(a.status)) reject("invalid_state", "轻量助手会话已失效");
    const action = BuiltinSuggestionAction.parse(p.action);
    if (action.type !== "none") {
      const rt = must(d, "agentRuntimes", action.runtimeId, "运行时条目");
      if (action.type === "open_settings" && action.prefill && rt.machineId !== null) reject("bad_request", "服务器条目的显示名跟随机器，不能预填改名");
    }
    if (d.find("requests", { kind: "builtin_suggestion", status: "pending" }).length >= 3) reject("limit_exceeded", "已有 3 条待处理的轻量助手建议，请等用户处理");
    const req = newRequest(d, {
      kind: "builtin_suggestion", responseCapability: "platform", agentId: a.id, dotId: a.dotId,
      generation: a.generation, title: p.title, body: p.reason,
      options: [{ id: "dismiss", label: "忽略" }], data: { action },
    });
    d.result = { requestId: req.id };
  },
  "request.respond"(d, cmd) {
    const p = cmd.body.payload;
    if (cmd.actor === "dot" && p.by !== "dot") reject("forbidden", "Dot 只能以自己的身份回复");
    const r = must(d, "requests", p.requestId, "请求");
    if (r.kind === "builtin_suggestion" && cmd.actor !== "user") reject("forbidden", "轻量助手建议只能由用户在网页上处理");
    // 外部程序（m5-spec 5.6）：只能回答 Agent 的提问和 Dot 的提问，所有审批只能你在网页上处理。
    if (d.viaClient && r.kind !== "agent_question" && r.kind !== "dot_question") reject("forbidden", "审批只能你在网页上处理");
    if (p.by === "dot") {
      // Dot 只能回答自己的 Agent 的提问（D-45）。
      if (r.kind !== "agent_question") reject("forbidden", "只有你本人能回复审批和平台请求");
      const dot = must(d, "dots", r.dotId ?? "", "Dot");
      // 调用方必须是这个请求所属的专业 Dot（m2-spec 3.2）。
      const caller = callerDot(d, cmd);
      requireRole(d, caller ?? dot, "specialist");
      if (caller) requireOwnedBy(caller, r.dotId, "请求");
    }
    // 回复前一律重新读取最新状态，只有 pending 才接受（D-44）。
    if (r.status !== "pending") reject("invalid_state", `这个请求已经是 ${r.status}`);
    if (r.responseCapability === "not_resumable") reject("invalid_state", `这个请求已经无法回复：${r.notResumableReason ?? ""}`);
    if (r.responseCapability === "platform") {
      if (p.by !== "user") reject("forbidden", "只有你本人能回复平台请求");
      respondPlatform(d, r, p.optionId, p.text);
      d.result = { requestId: r.id, status: d.get("requests", r.id)!.status };
      return;
    }
    const a = must(d, "agents", r.agentId ?? "", "Agent");
    if (r.kind === "agent_approval") {
      if (p.answers !== undefined) reject("bad_request", "审批不能按问题回答，请选一个选项");
      if (!p.optionId || !r.options.some((o) => o.id === p.optionId)) reject("bad_request", `请从这些选项里选：${r.options.map((o) => o.id).join("、")}`);
      validateAgentApproval(d, a, r, p.optionId);
    }
    const { text, answers } = r.kind === "agent_question" ? splitAnswers(r, p, r.responseCapability === "live") : { text: p.text, answers: null };
    if (r.kind !== "agent_approval" && !text && !p.optionId) reject("bad_request", "回答不能为空");
    const response = { optionId: p.optionId, text, ...(answers ? { answers } : {}) };
    const answered = d.put("requests", { ...r, status: "answered", response, answeredBy: p.by, answeredAt: d.now });
    if (r.responseCapability === "live") {
      if (r.generation !== a.generation || !a.sessionLoaded) reject("conflict", "Agent 进程已经换过，这个请求已无法直接回复");
      d.effect({
        type: "agent.respond",
        payload: {
          agentId: a.id,
          requestId: r.id,
          response:
            r.kind === "agent_approval"
              ? { kind: "decision", optionId: p.optionId! }
              : { kind: "answer", text: answerText(r, p.optionId, text), ...(answers ? { answers } : {}) },
        },
      });
    } else {
      // 用新消息回答（D-155）：按插话的规则送出，由 schedule 决定插话还是开新一轮。
      // 4.9 插话那一列：正在停止、已归档的 Agent 不再收消息。
      if (a.status === "stopping" || a.status === "archived" || a.archivePending) reject("invalid_state", `Agent「${a.title}」${a.status === "stopping" ? "正在停止" : "已归档"}，不再收消息`);
      if (!a.pendingAnswerRequestIds.includes(r.id)) setAgent(d, a.id, { pendingAnswerRequestIds: [...a.pendingAnswerRequestIds, r.id] });
      // 全局暂停期间你回答的照常送出（m6-spec 4.7 第 5 点）：记下这一次暂停的编号，排队判断放行一次。Dot 回答的等继续以后。
      if (p.by === "user") markUserActedInPause(d, a.id);
      wakeLimitedIfFree(d, d.get("agents", a.id)!);
    }
    if (p.by === "user") {
      const what = r.kind === "agent_approval" ? `你处理了 Agent「${oneLine(a.title, 120)}」的审批「${oneLine(r.title, 200)}」：${p.optionId}` : `你回答了 Agent「${oneLine(a.title, 120)}」的提问「${clip(r.body, 300)}」：\n${answerText(r, p.optionId, text)}`;
      userActedOnAgent(d, d.get("agents", a.id)!, what);
    }
    d.result = { requestId: answered.id, status: "answered" };
  },

  "request.cancel"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    const caller = callerDot(d, cmd);
    requireRole(d, caller ?? dot, "specialist");
    const r = must(d, "requests", p.requestId, "请求");
    if (r.dotId !== dot.id) reject("forbidden", "这个请求不属于你");
    if (r.kind !== "agent_question") reject("forbidden", "只能撤销 Agent 的提问");
    if (r.status !== "pending") reject("invalid_state", `这个请求已经是 ${r.status}`);
    if (r.responseCapability === "live") reject("invalid_state", "Agent 正在等这个回答，请直接回答");
    d.put("requests", { ...r, status: "cancelled", resolvedAt: d.now });
    const a = r.agentId ? d.get("agents", r.agentId) : null;
    if (a && a.pendingAnswerRequestIds.includes(r.id)) setAgent(d, a.id, { pendingAnswerRequestIds: a.pendingAnswerRequestIds.filter((x) => x !== r.id) });
    d.result = { requestId: r.id, status: "cancelled" };
  },
};
