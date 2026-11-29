// SPDX-License-Identifier: GPL-3.0-or-later
// 抽屉里的一行行（设计稿 dot.html 的抽屉）：任务单、Agent、信息搜集、合并记录。
// 任务单和 Agent 的行是普通链接：在对话页的抽屉里点了，外层拦下来在抽屉里点进去一层（entityLinks.ts），
// 中键、Ctrl+点击照旧在新标签页打开详情页。
// 里程碑 4（m4-spec 第 10 节）：合并前的检查因为没有沙箱跑不了、停在 blocked 等你的合并（checkSkip=awaiting_user），
// 合并记录那一行下面写一句为什么，加一个"不跑检查直接合并"（先弹确认框）。只有你能点，Dot 不能代点。
// 合并记录的标题写任务单的编号和标题（没挂任务单的写分支名的最后一段），不写平台起的分支名（里面有内部编号）。
import { useState } from "react";
import type { ReactNode } from "react";
import type { Agent, InfoTask, Merge, Project, WorkOrder } from "@opendots/contracts";
import { commands, useCommand } from "../../../api/commands.ts";
import { qk } from "../../../api/keys.ts";
import { useMachineNames } from "../../../api/machines.ts";
import { useProjects } from "../../../api/queries.ts";
import { Button } from "../../../components/Button.tsx";
import { ConfirmDialog } from "../../../components/Dialog.tsx";
import type { IconName } from "../../../components/icons.tsx";
import { Row } from "../../../components/Layout.tsx";
import { DotName } from "../../../components/links.tsx";
import { StatusDot } from "../../../components/Status.tsx";
import { infoMode, infoTaskStatus, label, mergeSkip, mergeStatus, preset, workOrderStatus } from "../../../i18n/zh.ts";
import { machineNameOf, onMachineOf, queuedReasonText } from "../../../lib/machineRefs.ts";
import { links } from "../../../lib/router.ts";
import { AgentStatusDot } from "../../agents/AgentBits.tsx";
import { hostPresetLabel } from "../../agents/agentForm.ts";
import { hostEnvironmentLabel } from "../../agents/hostEnvironment.ts";
import { formatCost, formatDuration, infoDurationMs } from "../../info/info.ts";
import { deadlineState, planProgress, stallText } from "../../work-orders/workOrders.ts";
import { friendlyTime } from "../time.ts";
import { numLabel, useWorkOrderIndex } from "./workOrderIndex.ts";
import type { WorkOrderIndex } from "./workOrderIndex.ts";

/** "计划 2 / 4 · 截止 11月20日 18:00 · 总 Dot 下发 · 停滞 2"。 */
export function workOrderSub(wo: WorkOrder, showDot = false): ReactNode {
  const p = planProgress(wo.plan);
  const ds = deadlineState(wo, new Date());
  const stall = stallText(wo);
  const parts: ReactNode[] = [
    showDot && <DotName key="dot" dotId={wo.dotId} />,
    p.total ? `计划 ${p.done} / ${p.total}` : "还没有计划",
    wo.deadline && `${ds === "overdue" ? "已过截止 " : "截止 "}${friendlyTime(wo.deadline)}`,
    !showDot && wo.origin === "dot" && "总 Dot 下发",
    stall && <span key="stall" title={stall}>停滞 {wo.stall.count}</span>,
  ].filter(Boolean);
  return parts.map((x, i) => (
    <span key={i}>
      {i > 0 && " · "}
      {x}
    </span>
  ));
}

export function WorkOrderRow({ wo, idx, showDot, compact }: { wo: WorkOrder; idx: WorkOrderIndex; showDot?: boolean; compact?: boolean }) {
  return (
    <Row
      href={links.workOrder(wo.id)}
      icon="clipboard"
      num={numLabel(idx.numberOf(wo.id)) || undefined}
      title={wo.title}
      sub={compact ? undefined : workOrderSub(wo, showDot)}
      status={<StatusDot status={wo.status} label={label(workOrderStatus, wo.status)} />}
      chevron
      compact={compact}
      titleAttr={wo.title}
    />
  );
}

export function AgentRow({ a, compact }: { a: Agent; compact?: boolean }) {
  const machineNames = useMachineNames();
  const sub = [
    a.executionKind === "host" ? "电脑任务" : null,
    onMachineOf(machineNames, a.machineId),
    a.executionKind === "host" ? hostPresetLabel[a.preset] : label(preset, a.preset),
    a.executionKind === "host" && a.hostEnvironment ? hostEnvironmentLabel(a.hostEnvironment.state) : null,
    a.effectiveNetwork ? "联网" : null,
    // 等你批准派出的不写：右边的状态已经写着"等你批准派出"
    a.queuedReason !== "spawn_approval" ? queuedReasonText(a, machineNames) : null,
    a.lastActivityAt ? friendlyTime(a.lastActivityAt) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Row
      href={links.agent(a.id)}
      icon="bot"
      title={a.title}
      sub={compact ? undefined : sub}
      time={compact ? friendlyTime(a.lastActivityAt ?? a.updatedAt) : undefined}
      status={<AgentStatusDot a={a} />}
      chevron
      compact={compact}
      titleAttr={a.title}
    />
  );
}

function head(q: string, n = 60): string {
  const one = q.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

export function InfoRow({ t }: { t: InfoTask }) {
  return (
    <Row
      href={links.infoTask(t.id)}
      icon="search"
      title={head(t.question)}
      sub={[label(infoMode, t.mode), formatDuration(infoDurationMs(t, new Date())), formatCost(t.usage?.costUsd), friendlyTime(t.createdAt)].join(" · ")}
      status={<StatusDot status={t.status} label={label(infoTaskStatus, t.status)} />}
      chevron
      titleAttr={t.question}
    />
  );
}

/** 合并的项目在哪台服务器上（名字）；本机的、项目找不到的为 null。 */
export function mergeSkipMachine(m: Pick<Merge, "projectId">, projects: readonly Pick<Project, "id" | "machineId">[], names: ReadonlyMap<string, string>): string | null {
  const machineId = projects.find((p) => p.id === m.projectId)?.machineId ?? null;
  return machineId ? machineNameOf(names, machineId) : null;
}

/** 合并停在 blocked、等你点"不跑检查直接合并"（m4-spec 第 10 节）。 */
export function awaitingSkipChecks(m: Pick<Merge, "status" | "checkSkip">): boolean {
  return m.status === "blocked" && m.checkSkip === "awaiting_user";
}

/**
 * 合并的是什么：挂着任务单的写"#9 标题"；没挂的写分支名的最后一段，去掉平台起的"wo_<编号>-"前缀（"docs-cmb"）。
 * 完整的分支名只放进悬停提示（设计稿 README 第 7 条：不出现内部 id）。
 */
export function mergeSubject(m: Pick<Merge, "workOrderId" | "sourceBranch">, idx: Pick<WorkOrderIndex, "numberOf" | "byId">): { num: string; title: string; phrase: string } {
  const wo = m.workOrderId ? idx.byId.get(m.workOrderId) : undefined;
  if (wo) {
    const num = numLabel(idx.numberOf(wo.id));
    return { num, title: wo.title, phrase: `任务单${num ? ` ${num}` : ""}「${wo.title}」的改动` };
  }
  const branch = shortBranch(m.sourceBranch);
  return { num: "", title: branch, phrase: `分支 ${branch}` };
}

const WO_BRANCH = /^wo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-?/i;

/** 分支名的最后一段，去掉"wo_<编号>-"前缀；去完是空的留原样。 */
export function shortBranch(branch: string): string {
  const last = branch.split("/").pop() || branch;
  return last.replace(WO_BRANCH, "") || last;
}

/** 合并记录前面的图标：合进去了打勾，卡住的（冲突、检查没过、受阻、失败）是提醒，其余（排队、进行中）是时钟。 */
function mergeIcon(status: Merge["status"]): IconName {
  if (status === "merged") return "check";
  if (status === "conflicted" || status === "check_failed" || status === "blocked" || status === "failed") return "alert";
  return "clock";
}

/** 一句为什么没合并、一个"不跑检查直接合并"按钮，点了先弹确认框（红色只在框里）。 */
function SkipChecks({ m, subject }: { m: Merge; subject: string }) {
  const [open, setOpen] = useState(false);
  // 里程碑 7（m7-spec 8.3）：服务器上的项目，检查没跑是因为那台服务器上的沙箱用不了
  const projects = useProjects();
  const machineNames = useMachineNames();
  const machine = mergeSkipMachine(m, projects.data?.items ?? [], machineNames);
  const skip = useCommand(() => commands.mergeSkipChecks(m.id), {
    invalidate: () => [qk.merges({}), qk.merge(m.id)],
    onSuccess: () => setOpen(false),
  });
  return (
    <>
      <p className="cv-merge-msg">{machine ? mergeSkip.whyOn(machine) : mergeSkip.why}</p>
      <div className="cv-merge-act">
        <Button size="sm" disabled={skip.isPending} onClick={() => setOpen(true)}>
          {mergeSkip.button}
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        title={mergeSkip.confirmTitle}
        confirmLabel={mergeSkip.confirm}
        pending={skip.isPending}
        error={skip.error}
        onConfirm={() => skip.mutate()}
        onCancel={() => {
          skip.reset();
          setOpen(false);
        }}
      >
        <p>{mergeSkip.confirmBody(subject, m.targetBranch, machine)}</p>
      </ConfirmDialog>
    </>
  );
}

/**
 * 合并记录的一行：标题是合并的什么（"#9 导入招商银行 CSV 流水"），下面一行"合进 main · 2 个文件冲突 · 时间"，
 * 完整的分支名在悬停提示里。图标跟着状态（合进去了才打勾）。
 */
export function MergeRow({ m }: { m: Merge }) {
  const idx = useWorkOrderIndex();
  const skip = awaitingSkipChecks(m);
  const subject = mergeSubject(m, idx);
  return (
    <div className="cv-merge">
      <Row
        icon={mergeIcon(m.status)}
        num={subject.num || undefined}
        title={subject.title}
        titleAttr={`${m.sourceBranch} → ${m.targetBranch}`}
        sub={[mergeSkip.into(m.targetBranch), m.conflictFiles.length > 0 ? `${m.conflictFiles.length} 个文件冲突` : null, friendlyTime(m.updatedAt)]
          .filter(Boolean)
          .join(" · ")}
        status={<StatusDot status={m.status} label={label(mergeStatus, m.status)} />}
      />
      {/* 等你点的：核心写给 Dot 的那段话（"你不能代用户点"）不给你看，换成一句给你的 */}
      {skip ? <SkipChecks m={m} subject={subject.phrase} /> : m.message && <p className="cv-merge-msg">{m.message}</p>}
    </div>
  );
}
