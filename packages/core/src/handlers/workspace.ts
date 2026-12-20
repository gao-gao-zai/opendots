// SPDX-License-Identifier: GPL-3.0-or-later
// 工作区（2.3、6.1）和合并（6.6）的命令，以及动作结果里要用的工作区、合并步骤。
import type { CheckRun, Merge, Project, Workspace } from "@opendots/contracts";
import { mergeCheckpoints, posixAbsPathProblem, selectChecks } from "@opendots/contracts";
import { branchOrderProblem, mergeConfigHash, mergeProblem, orderRefScope } from "../managed-merge.ts";
import { projectMachineId } from "./machine.ts";
import { workflowWorkspaceBlocker } from "./workflow-state.ts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import {
  callerDot,
  clip,
  deliver,
  must,
  newRequest,
  noSandboxWhere,
  noteAgentUpdate,
  notify,
  oneLine,
  reject,
  requireAccepted,
  requireRole,
  setAgent,
  workspaceWriteLockHeld,
} from "./helpers.ts";

type H = Pick<HandlerMap, "workspace.request" | "workspace.remove" | "workspace.reinit" | "branch.merge" | "workspace.create" | "branch.merge.skip_checks" | "work_order.merge">;

/** 还没建好的 worktree 用占位路径，建好后由 workspace.create_worktree 的结果填上（6.1）。 */
export const PENDING_PATH_PREFIX = "pending:";

const LIVE_AGENT: readonly string[] = ["queued", "starting", "running", "waiting", "finishing", "stopping", "limited"];

function newCheckRun(d: Draft, x: Pick<CheckRun, "kind" | "agentId" | "turnId" | "mergeId" | "workspaceId">): CheckRun {
  return d.put("checkRuns", {
    id: d.newId("checkRun"),
    ...x,
    status: "running",
    results: [],
    artifacts: [],
    tree: null,
    startedAt: d.now,
    completedAt: null,
  });
}

/** worktree 建好之后：要复制被忽略的文件或者有批准过的初始化命令的，进入 initializing；否则直接 ready（2.3、D-139）。 */
export function beginInit(d: Draft, wsId: string): Workspace {
  const ws = must(d, "workspaces", wsId, "工作区");
  const prj = must(d, "projects", ws.projectId, "项目");
  const inits = d.find("commandConfigs", { projectId: prj.id, kind: "init", status: "approved" });
  if (inits.length === 0 && prj.copyIgnoredFiles.length === 0) {
    return d.update("workspaces", ws.id, { status: "ready", initFailReason: null });
  }
  const cr = newCheckRun(d, { kind: "init", agentId: null, turnId: null, mergeId: null, workspaceId: ws.id });
  d.effect({ type: "workspace.init", payload: { workspaceId: ws.id, checkRunId: cr.id } });
  return d.update("workspaces", ws.id, { status: "initializing", initFailReason: null, initCheckRunId: cr.id });
}

/** 重新初始化（2.3）：worktree 没建成的回到 creating，建好了的重新跑初始化。 */
export function reinitWorkspace(d: Draft, wsId: string): Workspace {
  const ws = must(d, "workspaces", wsId, "工作区");
  if (ws.kind === "worktree" && ws.path.startsWith(PENDING_PATH_PREFIX)) {
    d.effect({ type: "workspace.create_worktree", payload: { workspaceId: ws.id } });
    return d.update("workspaces", ws.id, { status: "creating", initFailReason: null });
  }
  return beginInit(d, ws.id);
}

/**
 * 工作区转为 init_failed（2.3）：被取消的只改状态；创建失败或初始化失败的，
 * 在等它的 Agent 转为 failed，给 Dot 投"初始化失败"，并通知你。
 */
export function workspaceInitFailed(d: Draft, wsId: string, reason: string, summary: string | null): void {
  const ws = d.update("workspaces", wsId, { status: "init_failed", initFailReason: reason });
  const waiting = d.find("agents", { workspaceId: ws.id, status: "queued" });
  if (reason === "已取消") {
    // 取消之后又有 Agent 来等这个工作区（取消时还没有）：重新初始化，不让它们一直排队。
    if (waiting.length > 0) reinitWorkspace(d, ws.id);
    return;
  }
  const byDot = new Map<string, string[]>();
  const detail = summary ? `\n输出摘要：\n${clip(summary, 3000)}` : "";
  for (const a of waiting) {
    const next = setAgent(d, a.id, { status: "failed", failReason: `工作区初始化失败：${reason}`, pendingIntent: null, queuedAt: null });
    // 没有 Dot 的 Agent（你直接建的，m2-spec 6.2）：归组时跳过，改成给你的通知。
    if (!a.dotId) {
      noteAgentUpdate(d, next, "init_failed", `工作区 ${ws.id} 初始化失败（${reason}），Agent 已转为 failed。修好初始化命令后可以重新初始化这个工作区。${detail}`);
      continue;
    }
    byDot.set(a.dotId, [...(byDot.get(a.dotId) ?? []), `「${oneLine(a.title, 120)}」（${a.id}）`]);
  }
  for (const [dotId, names] of byDot) {
    deliver(d, {
      dotId,
      kind: "init_failed",
      source: "platform",
      text: `工作区 ${ws.id} 初始化失败（${reason}），在等它的 Agent 已转为 failed：${names.join("、")}。修好初始化命令后，你可以请用户重新初始化，或者换一个工作区派新的 Agent。${detail}`,
      attrs: { workspace: ws.id },
    });
  }
  notify(d, "init_failed", `工作区初始化失败`, `${ws.path}：${reason}`, {});
}

// ---------- 合并（6.6） ----------

export const MERGE_ACTIVE: readonly Merge["status"][] = ["preparing", "checking", "applying"];
const MAX_MERGE_ATTEMPTS = 3;

export function startMerge(d: Draft, mergeId: string): void {
  const m = must(d, "merges", mergeId, "合并");
  const problem = mergeProblem(d, m);
  if (problem) return finishMerge(d, m.id, "blocked", "merge_result", problem);
  d.update("merges", m.id, { status: "preparing", attempt: m.attempt + 1, message: null });
  d.effect({ type: "merge.prepare", payload: { mergeId: m.id, projectId: m.projectId, targetBranch: m.targetBranch } });
}

function mergeText(m: Merge, head: string): string {
  return `${head}\n来源分支：${m.sourceBranch}\n目标分支：${m.targetBranch}`;
}

export function finishMerge(d: Draft, mergeId: string, status: Merge["status"], kind: "merge_result" | "merge_conflict" | "merge_check_failed" | "target_branch_busy", text: string): void {
  const m = d.update("merges", mergeId, { status, message: clip(text, 2000) });
  if (m.approval) return; // 详情展示结果，禁止将旧版检查输出转投新会话。
  deliver(d, { dotId: m.dotId, kind, source: "platform", text: mergeText(m, text), attrs: { merge: m.id, ...(m.workOrderId ? { work_order: m.workOrderId } : {}) } });
}

/** 准备完、没冲突之后：要不要跑检查（6.6 第 2 步）。你点了"不跑检查直接合并"的不跑（m4-spec 第 10 节）。 */
export function afterPrepare(d: Draft, mergeId: string, skipCheck: boolean): void {
  const m = must(d, "merges", mergeId, "合并");
  const approved = d.find("commandConfigs", { projectId: m.projectId, kind: "check", status: "approved" });
  const checks = selectChecks(approved, { when: "before_merge" });
  if (m.approval) {
    const problem = mergeProblem(d, { ...m, status: "checking" });
    if (problem) return finishMerge(d, m.id, "blocked", "merge_result", problem);
  }
  if (!m.approval && (skipCheck || checks.length === 0 || m.checkSkip === "user_approved")) {
    tryApply(d, m.id);
    return;
  }
  const cr = newCheckRun(d, { kind: "merge_check", agentId: null, turnId: null, mergeId: m.id, workspaceId: m.tempWorkspaceId ?? `merge:${m.id}` });
  d.update("merges", m.id, { status: "checking", checkRunId: cr.id });
  d.effect({ type: "merge.check", payload: { mergeId: m.id, projectId: m.projectId, targetBranch: m.targetBranch } });
}

/**
 * 合并前的检查因为没有沙箱跑不了（m4-spec 第 10 节）：不在沙箱外跑，合并停在 blocked，等你在网页上点"不跑检查直接合并"
 * （branch.merge.skip_checks，只有你能发）。告诉 Dot：它不能代你点。
 */
export function mergeChecksSkippedNoSandbox(d: Draft, mergeId: string): void {
  if (d.get("merges", mergeId)?.approval)
    return finishMerge(d, mergeId, "blocked", "merge_result", "受管合并必须通过沙箱检查，不能跳过");
  d.update("merges", mergeId, { checkSkip: "awaiting_user" });
  finishMerge(
    d,
    mergeId,
    "blocked",
    "merge_result",
    `没有合并：${noSandboxWhere(d, d.get("merges", mergeId)?.projectId)}，合并前的项目检查没有沙箱可用，没有跑。要合并，得由用户在网页上点"不跑检查直接合并"，你不能代用户点；需要的话用 ask_user 跟用户说明。`,
  );
}

/** 应用之前核对签出目标分支的那个工作区的写锁（6.6 第 3 步）。 */
export function tryApply(d: Draft, mergeId: string): void {
  const m = must(d, "merges", mergeId, "合并");
  const problem = mergeProblem(d, { ...m, status: "applying" });
  if (problem) return finishMerge(d, m.id, "blocked", "merge_result", problem);
  if (m.checkedOutAt) {
    const ws = d.find("workspaces", { projectId: m.projectId, path: m.checkedOutAt })[0];
    if (ws && workspaceWriteLockHeld(d, ws.id)) {
      finishMerge(d, m.id, "blocked", "target_branch_busy", `目标分支签出在 ${ws.path}，那里有可写的 Agent 正在干活，没有合并。等它结束后再请求合并。`);
      return;
    }
  }
  d.update("merges", m.id, { status: "applying" });
  d.effect({ type: "merge.apply", payload: { mergeId: m.id, projectId: m.projectId, targetBranch: m.targetBranch } });
}

/** 目标分支在准备之后动过：回到第 1 步，次数有上限（6.6）。 */
export function retryMerge(d: Draft, mergeId: string, why: string): void {
  const m = must(d, "merges", mergeId, "合并");
  if (m.approval) return finishMerge(d, m.id, "blocked", "merge_result", "分支已变化，请重新核对提交后批准");
  if (m.attempt >= MAX_MERGE_ATTEMPTS) {
    finishMerge(d, m.id, "failed", "merge_result", `合并失败：目标分支一直在变（${why}），已经重试 ${m.attempt} 次。`);
    return;
  }
  startMerge(d, m.id);
}

/**
 * 登记一个新 worktree，等 workspace.create_worktree 建好（6.1）。Dot 的 workspace.request 和你的 workspace.create（m2-spec 6.1）共用：
 * 建好之后照样走 workspace.init。起点为空用项目默认分支（D-93）。
 */
function newWorktree(d: Draft, prj: Project, x: { baseRef: string | null; shortName: string | null; workOrderId: string | null }): Workspace {
  if (!prj.isGitRepo) reject("invalid_state", "项目目录不是 git 仓库，不能新开 worktree");
  const mismatch = orderRefScope(d, prj.id, x.workOrderId, [x.baseRef ?? prj.defaultBranch]).problem;
  if (mismatch) reject("forbidden", mismatch);
  const id = d.newId("workspace");
  const ws = d.put("workspaces", {
    id,
    projectId: prj.id,
    path: `${PENDING_PATH_PREFIX}${id}`,
    kind: "worktree",
    status: "creating",
    branch: null,
    baseRef: x.baseRef ?? prj.defaultBranch,
    shortName: x.shortName,
    workOrderId: x.workOrderId,
    mergeId: null,
    initFailReason: null,
    initCheckRunId: null,
    artifacts: [],
    createdAt: d.now,
    updatedAt: d.now,
    // 冗余，从项目来（m7-spec 12.3）。
    machineId: prj.machineId ?? null,
  });
  d.effect({ type: "workspace.create_worktree", payload: { workspaceId: id } });
  return ws;
}

/** 网页表单里没填的项会是空字符串：当作没给。 */
function blankToNull(v: string | null): string | null {
  return v && v.trim() ? v.trim() : null;
}

export const workspaceHandlers: H = {
  "workspace.request"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    const prj = must(d, "projects", p.projectId, "项目");
    if (!dot.projectIds.includes(prj.id)) reject("forbidden", "这个项目没有绑定给你");
    if (p.workOrderId) {
      const wo = d.get("workOrders", p.workOrderId);
      if (!wo || wo.dotId !== dot.id) reject("forbidden", "这张任务单不属于你");
      if (wo.status === "rejected" || wo.status === "canceled") reject("forbidden", "该任务单已停止");
      requireAccepted(d, wo);
    }
    if (p.kind === "project_root") {
      const ws = d.find("workspaces", { projectId: prj.id, kind: "project_root" })[0];
      if (!ws) reject("not_found", "项目根目录的工作区不存在");
      d.put("workspaces", ws);
      d.result = { workspaceId: ws.id, status: ws.status, path: ws.path };
      return;
    }
    if (p.kind === "worktree") {
      const ws = newWorktree(d, prj, { baseRef: p.baseRef, shortName: p.shortName, workOrderId: p.workOrderId });
      d.result = { workspaceId: ws.id, status: ws.status };
      return;
    }
    if (!p.path) reject("bad_request", "用其他目录时请给出 path");
    // 里程碑 7（m7-spec 12.1）：服务器上的项目，目录是服务器上的路径，照 posixAbsPath 校验（本机的照旧不校验）。
    if (projectMachineId(d, prj.id) !== null) {
      const problem = posixAbsPathProblem(p.path);
      if (problem) reject("bad_request", `服务器上的路径不合格：${problem}`);
    }
    const req = newRequest(d, {
      kind: "workspace_request",
      responseCapability: "platform",
      dotId: dot.id,
      title: `${dot.name} 申请使用目录 ${p.path}`,
      body: p.reason || "（没有说明理由）",
      options: [
        { id: "approve", label: "批准" },
        { id: "reject", label: "拒绝" },
      ],
      data: { projectId: prj.id, path: p.path, workOrderId: p.workOrderId },
    });
    d.result = { requestId: req.id, status: "pending" };
  },

  "workspace.remove"(d, cmd) {
    const ws = must(d, "workspaces", cmd.body.payload.workspaceId, "工作区");
    const workflow = workflowWorkspaceBlocker(d, ws.id);
    if (workflow) reject("conflict", workflow);
    if (ws.kind === "project_root") reject("bad_request", "项目根目录不能清理");
    if (ws.kind === "merge_temp") reject("bad_request", "合并用的临时工作区由平台自己清理");
    if (ws.status !== "ready" && ws.status !== "init_failed") reject("invalid_state", `工作区处于 ${ws.status}`);
    const busy = d.find("agents", { workspaceId: ws.id }).filter((a) => LIVE_AGENT.includes(a.status) || a.sessionLoaded);
    if (busy.length > 0) reject("invalid_state", `工作区上还有活着的 Agent：${busy.map((a) => a.title).join("、")}。请先停止它们。`);
    if (ws.kind === "existing_dir" || ws.path.startsWith(PENDING_PATH_PREFIX)) {
      // 现有目录只是取消登记，不删任何文件。
      d.update("workspaces", ws.id, { status: "removed" });
    } else {
      d.update("workspaces", ws.id, { status: "removing" });
      d.effect({ type: "workspace.remove", payload: { workspaceId: ws.id } });
    }
    d.result = { workspaceId: ws.id };
  },

  "workspace.reinit"(d, cmd) {
    const ws = must(d, "workspaces", cmd.body.payload.workspaceId, "工作区");
    if (ws.status !== "init_failed") reject("invalid_state", "只有初始化失败的工作区可以重新初始化");
    const next = reinitWorkspace(d, ws.id);
    d.result = { workspaceId: ws.id, status: next.status };
  },

  "work_order.merge"(d, cmd) {
    if (d.viaClient || /^cmd:(bot|console):/.test(cmd.commandId)) reject("forbidden", "仅主控本人可批准合并");
    const p = cmd.body.payload;
    const order = must(d, "workOrders", p.workOrderId, "任务单");
    const managed = order.managed;
    const scope = managed?.scope;
    if (!managed || scope?.kind !== "project" || !scope.workspaceId) reject("forbidden", "需要固定的项目工作区");
    if ((managed.mergeVersion ?? 0) !== p.mergeVersion) reject("conflict", "合并批准已变化，请刷新并重新核对");
    const mergeVersion = p.mergeVersion + 1;
    const checkpoints = mergeCheckpoints(order.plan, managed);
    if (!p.checkpoints && checkpoints.length !== 1) reject("conflict", "请刷新并逐项核对本版的写入提交");
    if (d.find("merges", { workOrderId: order.id }).some(row => row.approval?.revision === p.revision &&
        (row.status === "queued" || MERGE_ACTIVE.includes(row.status) || row.status === "merged")))
      reject("conflict", "本版已有在途或已完成的合并");
    const id = d.newId("merge");
    const merge: Merge = {
      id, projectId: scope.projectId, dotId: order.dotId, workOrderId: order.id,
      sourceBranch: p.sourceBranch, targetBranch: p.targetBranch, status: "queued",
      approval: { revision: p.revision, mergeVersion, workspaceId: scope.workspaceId, sourceCommit: p.sourceCommit,
        checkpoints: p.checkpoints ?? checkpoints,
        targetCommit: p.targetCommit, configHash: mergeConfigHash(d, scope.projectId) },
      oldTarget: null, mergeCommit: null, tree: null, conflictFiles: [], checkRunId: null, tempWorkspaceId: null,
      checkedOutAt: null, attempt: 0, message: null, createdAt: d.now, updatedAt: d.now, checkSkip: null,
    };
    d.update("workOrders", order.id, { managed: { ...managed, mergeVersion }, updatedAt: d.now });
    const problem = mergeProblem(d, merge);
    if (problem) reject("forbidden", problem);
    d.put("merges", merge);
    d.result = () => ({ mergeId: id, status: d.get("merges", id)!.status });
  },

  "branch.merge"(d, cmd) {
    const p = cmd.body.payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    callerDot(d, cmd);
    requireRole(d, dot, "specialist");
    const prj = must(d, "projects", p.projectId, "项目");
    if (!dot.projectIds.includes(prj.id)) reject("forbidden", "这个项目没有绑定给你");
    if (!prj.isGitRepo) reject("invalid_state", "项目目录不是 git 仓库");
    const wo = p.workOrderId ? d.get("workOrders", p.workOrderId) : null;
    // 同一 Dot 办理的不同任务也不能借用彼此的工作区。
    if (wo && wo.dotId !== dot.id) reject("forbidden", "这张任务单不属于你");
    if (wo) requireAccepted(d, wo);
    const target = p.targetBranch ?? prj.defaultBranch;
    const mismatch = branchOrderProblem(d, { ...p, targetBranch: target });
    if (mismatch) reject("forbidden", mismatch);
    if (target === p.sourceBranch) reject("bad_request", "来源分支和目标分支相同");
    const id = d.newId("merge");
    d.put("merges", {
      id,
      projectId: prj.id,
      dotId: dot.id,
      workOrderId: p.workOrderId,
      sourceBranch: p.sourceBranch,
      targetBranch: target,
      status: "queued",
      oldTarget: null,
      mergeCommit: null,
      tree: null,
      conflictFiles: [],
      checkRunId: null,
      tempWorkspaceId: null,
      checkedOutAt: null,
      attempt: 0,
      message: null,
      createdAt: d.now,
      updatedAt: d.now,
      checkSkip: null,
    });
    // 同一个"项目 + 目标分支"一次只处理一个，由 schedule 开始（6.6）。
    d.result = () => ({ mergeId: id, status: d.get("merges", id)!.status });
  },

  /**
   * "不跑检查直接合并"（m4-spec 第 10 节）：没有沙箱、停在 blocked 等你确认的合并，从第 1 步重新合并一次，这次不跑检查。
   * 只有你能发（USER_ONLY_COMMANDS），Dot 不能代你点。目标分支可能已经动过，所以从准备重新来，尝试次数清零。
   */
  "branch.merge.skip_checks"(d, cmd) {
    const m = must(d, "merges", cmd.body.payload.mergeId, "合并");
    if (m.approval || mergeProblem(d, m)) reject("forbidden", "受管合并不允许跳过检查");
    if (m.status !== "blocked" || m.checkSkip !== "awaiting_user") reject("invalid_state", "这个合并不在等\"不跑检查直接合并\"");
    d.update("merges", m.id, { status: "queued", checkSkip: "user_approved", attempt: 0, message: null });
    // 同一个"项目 + 目标分支"一次只处理一个，由 schedule 开始（6.6）。
    d.result = () => ({ mergeId: m.id, status: d.get("merges", m.id)!.status });
  },

  /**
   * 你直接新开 worktree（m2-spec 6.1）：和 Dot 的 workspace_request 走同一套动作（workspace.create_worktree、workspace.init），
   * 只是不带 Dot、不挂任务单（分支名用 adhoc，D-132），也不用批准。建好之后可以在上面新建 Agent（agent.create）。
   */
  "workspace.create"(d, cmd) {
    const p = cmd.body.payload;
    const prj = must(d, "projects", p.projectId, "项目");
    const ws = newWorktree(d, prj, { baseRef: blankToNull(p.baseRef), shortName: blankToNull(p.shortName), workOrderId: null });
    d.result = { workspaceId: ws.id, status: ws.status };
  },
};
