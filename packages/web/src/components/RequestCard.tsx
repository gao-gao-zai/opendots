// SPDX-License-Identifier: GPL-3.0-or-later
// 一条等你处理的请求（m1-spec 2.3、D-135、D-161）：对话页、收件箱、Agent 页共用，按种类显示内容和回复方式。
// 样子照设计稿的审批卡（dot.html、inbox.html、agent.html）：
// - 对话页和 Agent 自己的页面是紧凑的一张："等你批准 · Agent「…」想运行一条命令"，下面只有理由、命令（只出现一次）、
//   批准和拒绝。时间、任务单、阻塞与否在标题行的悬停提示里，运行目录和工作区在命令的悬停提示里；
//   Agent 页上写"这个 Agent"，不链到自己。
// - 收件箱多一行"前后端管家 · #12 登录页加记住我"（任务单是蓝色链接 cv-req-wo），时间在右上角。
// - 决定统一写"批准 / 拒绝"（decisionLabel）；别的选项（本会话内都批准、拒绝并中止这一轮）、附一句说明、
//   请求原文收在按钮后面的"…"菜单里。提问是原话加快捷回答和回复框。
// - 有快捷回答的提问，自己写的回答收在"其他回答…"后面（不和对话页底部的输入框抢眼）；没有快捷回答的直接给回复框。
//   回答框、附言框不带拖拽角，随内容长高（lib/useAutoGrow.ts）。
// 里程碑 4（m4-spec 11.2、3.5、5.7）：
// - 派活批准写出条目（"智能体"一行）和要你批准的理由（请求 data 里的 reason），降过档的写请求的是哪一档；
//   约束强度收在"说明"里。
// - Claude 的审批（can_use_tool）四个选项都是按钮：批准、本会话都允许、拒绝、拒绝并停止；"本会话都允许"会加的规则原文
//   写在下面一行。正文里的"工具：""参数："不重复画（请求原文在"…"菜单里）。
// - 一次问几个问题的提问（Claude 的 AskUserQuestion、Codex 的 requestUserInput），每个问题一组选项，一起回答：
//   发 answers（q0～q3，多选用 ", " 连接），另带一段"q0: …"一行一个的 text。
// 里程碑 5（m5-spec 7.3、7.6、11.2）：Dot 申请定时任务（schedule_request）写出完整的指令、时间的说法、接下来 3 次、粗估花费和
//   Dot 写的理由；"批准"直接发 schedule.create（fromRequestId），"改了再批"打开预填好的表单，"拒绝"必须写理由（会告诉 Dot）。
// 样子在 styles/conversation.css（cv-req）和 base.css 的 .approval。
import { BuiltinSuggestionCard } from "./BuiltinSuggestionCard.tsx";
import { useState } from "react";
import type { FormEvent } from "react";
import type { ReactNode } from "react";
import type { AgentPreset, Request } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { hostPresetLabel, hostPresetMeaning } from "../pages/agents/agentForm.ts";
import { qk } from "../api/keys.ts";
import { useMachineNames } from "../api/machines.ts";
import { useAgent, useDots, useProjects, useSettings, useWorkspaces } from "../api/queries.ts";
import { RUN_ON_LABEL, runOnOf, runOnText } from "../lib/checkRunOn.ts";
import { dotNameProblem } from "../lib/dotName.ts";
import { bodyWithoutRisk, noSandboxRiskOf, spawnMachineLine, spawnMachineName } from "../lib/machineRefs.ts";
import { dataString, dotProposalOf, infoApprovalOf, requestData, responseUi } from "../lib/requests.ts";
import type { ResponseOption } from "../lib/requests.ts";
import { links, useRoute } from "../lib/router.ts";
import { statusDotKind } from "../lib/status.ts";
import { useAutoGrow } from "../lib/useAutoGrow.ts";
import {
  commandConfigKind,
  infoMode,
  label,
  levelMeaning,
  networkMeaning,
  preset as presetLabel,
  presetMeaning,
  requestCard as tr,
  requestStatus,
  responseCapability,
  workspaceKind,
} from "../i18n/zh.ts";
import { useWorkOrderIndex } from "../pages/dots/drawer/workOrderIndex.ts";
import { When } from "../pages/dots/When.tsx";
import { ScheduleRequestDetails, scheduleRequestBlocked, useScheduleRequestPreview } from "../pages/schedules/ScheduleRequestDetails.tsx";
import { WorkflowApprovalCard } from "../pages/work-orders/WorkflowApprovalCard.tsx";
import { friendlyTime } from "../pages/dots/time.ts";
import { Button, ButtonLink } from "./Button.tsx";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";
import { DotLink, DotName, ProjectName } from "./links.tsx";
import { Menu } from "./Menu.tsx";
import type { MenuEntry } from "./Menu.tsx";
import { StatusDot, Tag } from "./Status.tsx";
import { ErrorBox, JsonFold } from "./ui.tsx";

const PRESETS: readonly string[] = ["read_only", "ask", "workspace_write", "full_access"];

/**
 * 一行带图标的说明（权限的含义、联网的后果）：平常是弱化的一行，图标分大类（权限 shield、联网 globe）；
 * 只有完全访问用红色的警告图标（颜色只表达状态和危险）。
 */
function Note({ children, danger, icon = "info" }: { children: ReactNode; danger?: boolean; icon?: IconName }) {
  return (
    <p className={`cv-req-note${danger ? " is-danger" : ""}`}>
      <Icon name={danger ? "alert" : icon} size="sm" />
      <span>{children}</span>
    </p>
  );
}

/** 工作区给人看的名字（项目名，worktree 再带上简短名或分支）和目录。找不到时为 null。 */
interface WorkspaceInfo {
  name: string;
  path: string;
  /** 里程碑 7：服务器上的工作区在哪台机器上，本机的为 null。 */
  machineId: string | null;
}

function useWorkspaceInfo(workspaceId: string | null): WorkspaceInfo | null {
  const workspaces = useWorkspaces();
  const projects = useProjects();
  if (!workspaceId) return null;
  const ws = workspaces.data?.items.find((w) => w.id === workspaceId);
  if (!ws) return null;
  const project = projects.data?.items.find((p) => p.id === ws.projectId);
  const extra = ws.kind === "worktree" ? (ws.shortName ?? ws.branch) : null;
  return { name: `${project?.name ?? label(workspaceKind, ws.kind)}${extra ? ` · ${extra}` : ""}`, path: ws.path, machineId: ws.machineId ?? null };
}

/** 目录的最后一段（找不到工作区时只给目录，用它当名字，全路径放进悬停提示）。 */
function baseName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

/** 派活批准里实际联不联网（m4-spec 3.4）：新的请求带 effectiveNetwork，老的只有联网开关。 */
function spawnNetwork(d: Record<string, unknown>): boolean {
  return typeof d.effectiveNetwork === "boolean" ? d.effectiveNetwork : d.network === true;
}

/** 理由只是在重复联网开关（"codex 联网开关打开"）：下面联网的后果那一行已经说了，不另写。 */
export function reasonOnlyNetwork(reason: string): boolean {
  return reason.endsWith("联网开关打开") && !reason.includes("，也");
}

/**
 * 派活批准（样稿 inbox.html 的第三张卡）：要做的事、智能体（条目的名字）、权限标签，下面一行为什么要你批准
 * （m4-spec 3.5，请求 data 里的 reason；完全访问的写它的后果）；联网开关打开的再写联网的后果（理由只是"联网开关打开"的不另写理由）。
 * 工作区、档位的意思、实际的约束强度收在"说明"里，任务简报收在"任务简报"里，两个折叠块并排一行。
 * onAgentPage：在这个 Agent 自己的页上，概况卡片写了智能体和权限，时间线写了任务简报，这里只留理由和"说明"。
 */
function SpawnDetails({ r, onAgentPage = false }: { r: Request; onAgentPage?: boolean }) {
  const d = requestData(r);
  const p = dataString(d, "preset");
  const requested = dataString(d, "levelRequested");
  const host = d.executionKind === "host";
  const network = d.network === true;
  const effNet = spawnNetwork(d);
  const runtimeName = dataString(d, "runtimeName");
  const reason = dataString(d, "reason");
  const enforcementText = dataString(d, "enforcementText");
  const brief = dataString(d, "brief");
  const path = dataString(d, "workspacePath");
  const ws = useWorkspaceInfo(dataString(d, "workspaceId"));
  const wsName = ws?.name ?? (path ? baseName(path) : null);
  const wsPath = ws?.path ?? path;
  // 里程碑 7（m7-spec 11.2 末、8.3、13.2）：服务器上的写明在哪台服务器上；没有沙箱的写风险
  const machineNames = useMachineNames();
  const machine = spawnMachineName(d, ws?.machineId ?? null, machineNames);
  const risk = noSandboxRiskOf(d);
  const levelNote = p && p !== "full_access" && PRESETS.includes(p) ? (host ? hostPresetMeaning : levelMeaning)[p as AgentPreset] : null;
  const netNote = network && p !== "full_access";
  const explain = (wsName || levelNote || enforcementText) && (
    <details className="fold">
      <summary>说明</summary>
      <div className="fold-body cv-req-explain">
        {host && <p>执行目标：电脑任务；平台分配专用工作目录，无需项目。</p>}
        {wsName && (
          <p>
            工作区：<span title={wsPath ? `目录：${wsPath}` : undefined}>{wsName}</span>
          </p>
        )}
        {levelNote && (
          <p>
            {label(host ? hostPresetLabel : presetLabel, p)}：{levelNote}
          </p>
        )}
        {enforcementText && <p>{tr.enforcement(enforcementText)}</p>}
      </div>
    </details>
  );
  const notes = (
    <>
      {machine && <Note icon="monitor">{spawnMachineLine(machine, host)}</Note>}
      {risk ? (
        // 服务器上没有沙箱的 Codex（m7-spec 8.3）：只能完全访问、每次要你批准，写明能碰到什么
        <Note danger>
          <strong>没有沙箱：</strong>
          {risk}
        </Note>
      ) : p === "full_access" ? (
        <Note danger>
          <strong>完全访问：</strong>
          {host ? hostPresetMeaning.full_access : presetMeaning.full_access}
        </Note>
      ) : (
        reason && !(netNote && reasonOnlyNetwork(reason)) && <Note icon="shield">{tr.spawnWhy(reason)}</Note>
      )}
      {netNote && <Note icon="globe">{networkMeaning}</Note>}
    </>
  );
  if (onAgentPage)
    return (
      <>
        {notes}
        {explain}
      </>
    );
  return (
    <>
      <dl className="kv">
        {host && <><dt>执行目标</dt><dd>电脑任务</dd></>}
        {machine && <><dt>服务器</dt><dd>{machine}</dd></>}
        {r.body && (
          <>
            <dt>要做的事</dt>
            <dd className="msg-text">{bodyWithoutRisk(r.body, risk)}</dd>
          </>
        )}
        {runtimeName && (
          <>
            <dt>智能体</dt>
            <dd>{runtimeName}</dd>
          </>
        )}
        <dt>权限</dt>
        {/* "说明""任务简报"两个折叠块跟在权限标签后面，不另占一行；展开的那个换到下一行占满 */}
        <dd className="cv-req-perm">
          <Tag tone={p === "full_access" ? "danger" : undefined}>{p ? label(host ? hostPresetLabel : presetLabel, p) : "—"}</Tag>
          {effNet ? <Tag>联网</Tag> : <Tag>不联网</Tag>}
          {requested && requested !== p && <span className="cv-req-down">{tr.requestedLevel(label(presetLabel, requested))}</span>}
          {explain}
          {brief && (
            <details className="fold">
              <summary>任务简报</summary>
              <div className="fold-body msg-text">{brief}</div>
            </details>
          )}
        </dd>
      </dl>
      {notes}
    </>
  );
}

function WorkspaceDetails({ r }: { r: Request }) {
  const d = requestData(r);
  const kind = dataString(d, "kind");
  return (
    <dl className="kv">
      <dt>项目</dt>
      <dd><ProjectName projectId={dataString(d, "projectId")} /></dd>
      <dt>方式</dt>
      <dd>{kind === "existing_dir" ? "使用一个现有目录" : kind === "project_root" ? "直接在项目根目录里干活" : kind === "worktree" ? "新开 worktree" : (kind ?? "—")}</dd>
      {dataString(d, "path") && (
        <>
          <dt>目录</dt>
          <dd><code>{dataString(d, "path")}</code></dd>
        </>
      )}
      {dataString(d, "baseRef") && (
        <>
          <dt>起点</dt>
          <dd><code>{dataString(d, "baseRef")}</code></dd>
        </>
      )}
      {dataString(d, "reason") && (
        <>
          <dt>理由</dt>
          <dd>{dataString(d, "reason")}</dd>
        </>
      )}
    </dl>
  );
}

function CommandConfigDetails({ r }: { r: Request }) {
  const d = requestData(r);
  const kind = dataString(d, "kind");
  const runOn = kind === "check" ? runOnOf({ kind: "check", runOn: d.runOn }) : null;
  return (
    <>
      <dl className="kv">
        <dt>项目</dt>
        <dd><ProjectName projectId={dataString(d, "projectId")} /></dd>
        <dt>种类</dt>
        <dd>{label(commandConfigKind, kind)}</dd>
        {dataString(d, "name") && (
          <>
            <dt>名字</dt>
            <dd>{dataString(d, "name")}</dd>
          </>
        )}
        {dataString(d, "timeoutSec") && (
          <>
            <dt>超时</dt>
            <dd>{dataString(d, "timeoutSec")} 秒</dd>
          </>
        )}
        {runOn && (
          <>
            <dt>什么时候跑</dt>
            <dd className="cv-req-runon">
              <span>{runOnText(runOn)}</span>
              <ul>
                {(["afterReport", "readOnlyAgents", "beforeMerge"] as const).map((k) => (
                  <li key={k}>
                    {RUN_ON_LABEL[k].label}：{runOn[k] ? "是" : "否"}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
      </dl>
      {dataString(d, "commandLine") && (
        <pre className="cmd">
          <span className="p">$</span>
          {dataString(d, "commandLine")}
        </pre>
      )}
      <Note>
        {kind === "init"
          ? "批准后，每次新建工作区时，平台会在沙箱里用这条命令初始化它（比如安装依赖）。"
          : "批准后，平台按上面的时机在沙箱里跑这条检查命令：交回汇报后跑的，结果附在汇报里交给 Dot；合并前跑的，通过了才合并。"}
      </Note>
    </>
  );
}

/** 总 Dot 建议新建 Dot（m2-spec 3.2）：名字、职责、项目、理由。平台不替你建，"按建议创建"打开预填的表单。 */
function ProposalDetails({ r }: { r: Request }) {
  const p = dotProposalOf(r);
  // 服务端收建议时已经核对过名字（dot.propose），这里再照同样的规则看一遍：以前收下的建议可能不合现在的规则。
  // 只在还能"按建议创建"（待处理）时提示；处理过的建议不用再改名字。
  const nameProblem = r.status === "pending" ? dotNameProblem(p.name) : null;
  return (
    <>
      {nameProblem && <div className="notice danger">建议的名字不能直接用：{nameProblem}。按建议创建时请在表单里改一下。</div>}
      <dl className="kv">
        <dt>建议的名字</dt>
        <dd>{p.name}</dd>
        <dt>职责</dt>
        <dd className="msg-text">{p.charter || <span className="muted">（没写）</span>}</dd>
        <dt>项目</dt>
        <dd>
          {p.projectIds.length === 0 ? (
            <span className="muted">不绑定项目</span>
          ) : (
            p.projectIds.map((id, i) => (
              <span key={id}>
                {i > 0 && "、"}
                <ProjectName projectId={id} />
              </span>
            ))
          )}
        </dd>
        <dt>理由</dt>
        <dd className="msg-text">{p.reason || <span className="muted">（没写）</span>}</dd>
      </dl>
    </>
  );
}

/** 来源一栏：请求里带了就用请求的（发起时启用的），没带就列当前设置里启用的。 */
function SourceList({ names }: { names: readonly string[] }) {
  return <>{names.length ? names.join("、") : <span className="muted">没有启用的</span>}</>;
}

/**
 * 联网信息搜集要你批准（m2-spec 4.2）：问题全文（按纯文本），下面一行"会发给"哪些搜索来源和 MCP 服务。
 * 发起的 Dot 在标题里，信息搜集任务的链接是标题里的"联网搜集信息"，模式写在"会发给"那行的悬停提示里。
 */
function InfoApprovalDetails({ r }: { r: Request }) {
  const a = infoApprovalOf(r);
  const settings = useSettings();
  const info = settings.data?.info;
  // 请求里没带来源列表时，列出当前设置里启用的（批准后按任务开始时的设置走）。
  const search = a.searchSources ?? info?.searchSources.filter((s) => s.enabled).map((s) => s.label) ?? [];
  const mcp = a.mcpServers ?? info?.mcpServers.filter((m) => m.enabled).map((m) => m.label) ?? [];
  const fromSettings = "（当前设置里启用的）";
  return (
    <>
      <pre className="ext-block cv-req-question" title="批准后，搜索词和要打开的网址都从这段问题里来">
        {a.question}
      </pre>
      <p className="cv-req-note" title={a.mode ? `模式：${label(infoMode, a.mode)}` : undefined}>
        <Icon name="globe" size="sm" />
        <span>
          批准后，搜索词和网址从这段问题里来，发给搜索来源{a.searchSources ? "" : fromSettings}：<SourceList names={search} />；MCP 服务
          {a.mcpServers ? "" : fromSettings}：<SourceList names={mcp} />
        </span>
      </p>
    </>
  );
}

function rec(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v;
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) return v.join(" ");
  return null;
}

export interface ApprovalCommand {
  command: string | null;
  cwd: string | null;
  /** 为什么要做（Agent 写的理由）。 */
  reason: string | null;
  /** 正文里剩下的（联网的地址这类）。 */
  rest: string;
}

/** Claude 的审批（m4-spec 5.7，claude-runner 的 can_use_tool）：工具、要动的东西、理由、"本会话都允许"会加的规则。 */
export interface ClaudeApproval {
  toolName: string;
  /** 命令、路径、网址、查询之一（正文里"命令：…"那一行，可能接着占几行）。 */
  target: { label: string; value: string } | null;
  /** 说明（Agent 自己写的那句）。 */
  reason: string | null;
  /** "原因："那一行（SDK 给的，多半是档位的泛泛说明，比如"每步审批档位下跑命令要你批准"）：只放进标题行的悬停提示。 */
  why: string | null;
  /** SDK 指出的涉及路径。 */
  blockedPath: string | null;
  /** "本会话都允许"会加的规则原文（`Bash(npm test:*)`）；没有这个选项时为空。 */
  sessionRules: string[];
}

const CLAUDE_TARGET = /^(命令|路径|网址|查询)：\s*(.*)$/;

/**
 * 认 Claude 的审批：原生方法是 can_use_tool 的 agent_approval。按 claude-runner 写的正文拆开：
 * 说明、"命令：/路径：/网址：/查询："（值可能接着占几行）、"涉及路径："、"原因："、"选"本会话都允许"：…"；
 * "工具："和"参数："两行以后不要（工具名在原始请求里，参数在请求原文里）。不是 Claude 的返回 null。
 */
export function claudeApprovalOf(r: Pick<Request, "kind" | "nativeMethod" | "nativeParams" | "body">): ClaudeApproval | null {
  if (r.kind !== "agent_approval" || r.nativeMethod !== "can_use_tool") return null;
  const np = rec(r.nativeParams);
  let target: ClaudeApproval["target"] = null;
  let blockedPath = typeof np.blockedPath === "string" ? np.blockedPath : null;
  let why: string | null = null;
  let sessionRules: string[] = [];
  const said: string[] = [];
  let inTarget = false;
  for (const line of r.body.split("\n")) {
    if (/^(工具|参数)：/.test(line)) break;
    const t = CLAUDE_TARGET.exec(line);
    if (t && !target) {
      target = { label: t[1]!, value: t[2]!.trim() };
      inTarget = true;
      continue;
    }
    const m = /^(涉及路径|原因)：\s*(.*)$/.exec(line);
    if (m) {
      inTarget = false;
      if (m[1] === "涉及路径") blockedPath ??= m[2]!.trim() || null;
      else why = m[2]!.trim() || null;
      continue;
    }
    const rule = /^选"本会话都允许"：(.*)$/.exec(line);
    if (rule) {
      inTarget = false;
      sessionRules = [...rule[1]!.matchAll(/`([^`]+)`/g)].map((x) => x[1]!);
      continue;
    }
    if (inTarget && target) target.value += `\n${line}`;
    else if (line.trim()) said.push(line.trim());
  }
  const reason = said.join("\n") || null;
  return { toolName: typeof np.toolName === "string" ? np.toolName : "", target, reason, why, blockedPath, sessionRules };
}

const CLAUDE_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Claude 的工具在标题行里怎么说（"想运行一条命令"），和抽屉状态行的一句话（"一条命令"）。 */
function claudeToolWhat(toolName: string): { action: string; what: string } {
  if (toolName === "Bash") return { action: "想运行一条命令", what: "一条命令" };
  if (CLAUDE_EDIT_TOOLS.has(toolName)) return { action: "想修改文件", what: "修改文件" };
  if (toolName === "WebFetch" || toolName === "WebSearch") return { action: "想联网", what: "联网" };
  if (toolName === "Read") return { action: "想读文件", what: "读文件" };
  return { action: `想用工具 ${toolName || "（没写）"}`, what: `：${toolName || "工具"}` };
}

/**
 * Agent 审批里的命令、运行目录和理由：先看原始请求（codex 的 command、cwd、reason），再看正文里
 * "命令：…""目录：…""原因：…"这几行（adapter-codex 写的）；标题是"运行 <命令>"、正文第一段就是命令的也认。
 */
export function approvalCommand(r: Pick<Request, "kind" | "title" | "body" | "nativeMethod" | "nativeParams">): ApprovalCommand {
  const claude = claudeApprovalOf(r);
  if (claude) {
    const isCmd = claude.target?.label === "命令";
    return { command: isCmd ? claude.target!.value : null, cwd: null, reason: claude.reason, rest: "" };
  }
  const np = rec(r.nativeParams);
  let command = str(np.command);
  let cwd = str(np.cwd);
  let reason = str(np.reason);
  const rest: string[] = [];
  for (const line of r.body.split("\n")) {
    const m = /^(命令|目录|原因)：\s*(.*)$/.exec(line);
    if (m) {
      const v = m[2]!.trim() || null;
      if (m[1] === "命令") command ??= v;
      else if (m[1] === "目录") cwd ??= v;
      else reason ??= v;
      continue;
    }
    rest.push(line);
  }
  let left = rest.join("\n").trim();
  if (!command && /^运行\s+\S/.test(r.title)) {
    const cmd = r.title.replace(/^运行\s+/, "").trim();
    const paras = left.split(/\n\s*\n/);
    if (paras[0]?.trim() === cmd) left = paras.slice(1).join("\n\n").trim();
    command = cmd;
  }
  if (!reason && left) {
    reason = left;
    left = "";
  }
  return { command, cwd, reason, rest: left };
}

/** 审批卡头上"Agent「…」"后面的那半句。 */
function approvalAction(title: string, hasCommand: boolean): string {
  if (title.startsWith("运行") && hasCommand) return "想运行一条命令";
  switch (title) {
    case "修改文件":
      return "想修改文件";
    case "允许联网":
      return "想联网";
    case "向命令的终端输入":
      return "想向命令的终端输入";
    case "申请额外权限":
      return "想申请额外权限";
  }
  return `：${title}`;
}

function isQuestion(r: Request): boolean {
  return r.kind === "agent_question" || r.kind === "dot_question";
}

/** 状态文字：待处理的写"等你批准 / 等你回答 / 等你决定"，处理过的写状态。 */
function stateText(r: Request): string {
  if (r.status === "expired" && r.responseCapability === "not_resumable" && r.autoReview?.status === "denied") return "自动审核已拒绝，无法安全回复";
  const nativeSource = r.autoReview?.source;
  if (r.status === "resolved" && r.answeredBy === "auto_review" && (r.autoReview?.status === "allowed" || r.autoReview?.status === "denied") && (nativeSource === "native_codex" || nativeSource === "native_claude")) {
    const runtime = nativeSource === "native_codex" ? "Codex" : "Claude";
    return `${runtime} 原生审核已${r.autoReview?.status === "denied" ? "拒绝" : r.autoReview?.status === "allowed" ? "批准一次" : "完成决定"}`;
  }
  if (r.answeredBy === "auto_review" && (r.status === "answered" || r.status === "resolved")) {
    const denied = r.autoReview?.status === "denied";
    const allowed = r.autoReview?.status === "allowed";
    if (r.kind === "spawn_approval") return denied ? "自动审核已拒绝本次派活" : allowed ? "自动审核已允许本次派活" : "自动审核已处理本次派活";
    const decision = denied ? "自动审核已拒绝" : allowed ? "自动审核已批准" : "自动审核已决定";
    return `${decision}，${r.status === "resolved" ? "回复已送达" : "正在回复"}`;
  }
  if (r.status !== "pending") return label(requestStatus, r.status);
  if (isQuestion(r)) return "等你回答";
  if (r.kind === "dot_proposal" || r.kind === "builtin_suggestion") return "等你决定";
  return "等你批准";
}

const APPROVAL_WHAT: Record<string, string> = {
  修改文件: "修改文件",
  允许联网: "联网",
  向命令的终端输入: "向命令的终端输入",
  申请额外权限: "额外权限",
};

/** 一句话说这条请求在等你什么（抽屉里 Agent 面板的状态行："等你批准一条命令"）。只看请求本身。 */
export function requestSummary(r: Request): string {
  if (r.status !== "pending") return label(requestStatus, r.status);
  switch (r.kind) {
    case "agent_approval": {
      const claude = claudeApprovalOf(r);
      if (claude) return `等你批准${claudeToolWhat(claude.toolName).what}`;
      if (r.title.startsWith("运行") && approvalCommand(r).command) return "等你批准一条命令";
      return `等你批准${APPROVAL_WHAT[r.title] ?? `：${r.title}`}`;
    }
    case "agent_question":
    case "dot_question":
      return "在问你一个问题";
    case "spawn_approval":
      return "等你批准派出";
    case "workflow_approval":
      return "等你决定设计与实现分工";
    case "workspace_request":
      return "等你批准工作区";
    case "command_config_approval":
      return "等你批准命令配置";
    case "info_approval":
      return "等你批准联网搜集";
    case "dot_proposal":
      return "等你决定要不要建新 Dot";
    case "builtin_suggestion":
      return "等你决定轻量助手的建议";
    // 里程碑 5（m5-spec 7.3）：Dot 申请定时任务。卡片的批准（预填的 schedule.create）归 F 块。
    case "schedule_request":
      return "等你批准定时任务";
  }
}

/** 批准类的词统一成"批准 / 拒绝"（样稿全站都这么写）；"本会话内都批准""拒绝并中止这一轮"这类带范围的照原样。 */
const APPROVE_WORDS = /^(允许|同意|通过|准许|授予)/;
const REJECT_WORDS = /^(不批准?|不允许|不同意|驳回)$/;

export function decisionLabel(o: Pick<ResponseOption, "label" | "tone">): string {
  if (o.tone === "approve") return o.label.replace(APPROVE_WORDS, "批准");
  if (o.tone === "reject" && REJECT_WORDS.test(o.label)) return "拒绝";
  return o.label;
}

/**
 * 决定按钮的悬停提示：换过字的写原来的字；Claude 的"本会话都允许"写它会加的规则（"以后这个会话里 Bash(npm test:*) 都不再问"），
 * 不在卡片上另占一行。
 */
export function buttonTitle(o: Pick<ResponseOption, "id" | "label" | "tone">, claude: Pick<ClaudeApproval, "sessionRules"> | null): string | undefined {
  if (claude && o.id === "allow_session" && claude.sessionRules.length) return tr.sessionRules(claude.sessionRules.join("、"));
  return decisionLabel(o) !== o.label ? o.label : undefined;
}

/**
 * 按钮上放哪几个决定：第一个批准类的（主按钮）和第一个拒绝类的；其余的进"…"菜单。
 * 批准类、拒绝类的一个都没有（认不出的选项）时全放按钮。
 */
export function splitDecisions(options: readonly ResponseOption[]): { buttons: ResponseOption[]; more: ResponseOption[] } {
  const approve = options.find((o) => o.tone === "approve");
  const reject = options.find((o) => o.tone === "reject");
  const buttons = [approve, reject].filter((o): o is ResponseOption => !!o);
  if (!buttons.length) return { buttons: [...options], more: [] };
  return { buttons, more: options.filter((o) => !buttons.includes(o)) };
}

// ---------- 一次问几个问题的提问（m4-spec 5.7） ----------

/** 提问里的一个问题（Claude 的 AskUserQuestion、Codex 的 requestUserInput 的 questions 里的一项）。 */
export interface AskQuestion {
  question: string;
  header: string | null;
  multiSelect: boolean;
  options: { label: string; description: string | null }[];
}

/** Claude 的 runner 只取前 4 个问题（和核心的 handlers/questions.ts 数法一样）。 */
const CLAUDE_MAX_QUESTIONS = 4;
/** request.respond 的 answers 只收 q0～q3；更多的问题只发"q0: …"那段 text。 */
const MAX_ANSWER_KEYS = 4;

/**
 * 提问里的问题，按 q0、q1… 的顺序，和核心数的一样（core 的 handlers/questions.ts）：只认 agent_question，
 * Claude 的看 nativeParams.input.questions（最多 4 个），Codex 的看 nativeParams.questions；没有 question 文字的不算。
 */
export function askQuestionsOf(r: Pick<Request, "kind" | "nativeMethod" | "nativeParams">): AskQuestion[] {
  if (r.kind !== "agent_question") return [];
  const np = rec(r.nativeParams);
  const raw = r.nativeMethod === "can_use_tool" ? rec(np.input).questions : r.nativeMethod === "item/tool/requestUserInput" ? np.questions : null;
  if (!Array.isArray(raw)) return [];
  const out: AskQuestion[] = [];
  for (const q of raw) {
    const x = rec(q);
    if (typeof x.question !== "string") continue;
    // 选项是 { label, description }（SDK、Codex）；只写了名字的也认
    const options = Array.isArray(x.options)
      ? x.options
          .map((o) => (typeof o === "string" ? { label: o } : rec(o)))
          .filter((o) => typeof o.label === "string")
          .map((o) => ({ label: o.label as string, description: typeof o.description === "string" && o.description ? o.description : null }))
      : [];
    out.push({ question: x.question, header: typeof x.header === "string" && x.header ? x.header : null, multiSelect: x.multiSelect === true, options });
  }
  return r.nativeMethod === "can_use_tool" ? out.slice(0, CLAUDE_MAX_QUESTIONS) : out;
}

/**
 * 要不要一组一组地回答：几个问题的（核心要求按 q0～q3 分别回答）；只有一个、可多选、带选项的也是
 * （请求上没有快捷回答，一组勾选比手打选项名好用）。
 */
export function answersByGroup(qs: readonly AskQuestion[]): boolean {
  return qs.length > 1 || (qs.length === 1 && qs[0]!.multiSelect && qs[0]!.options.length > 0);
}

/** 一个问题的回答：单选的，自己写了就用自己写的，不然用选中的；多选的，选中的加上自己写的，用 ", " 连接（claude 验证 4.9）。 */
export function groupAnswer(q: Pick<AskQuestion, "multiSelect">, picked: readonly string[], own: string): string {
  const mine = own.trim();
  if (!q.multiSelect) return mine || picked[0] || "";
  return [...picked, ...(mine ? [mine] : [])].join(", ");
}

/**
 * 一组一组的回答拼成 request.respond 的请求体（m4-spec 5.7）：只有一个问题的照旧只发 text；几个问题的发 answers（q0～q3），
 * 另带一段"q0: …"一行一个的 text（超过 4 个问题时只发这段）。有没回答的返回 null。
 */
export function groupedResponse(values: readonly string[]): { optionId: null; text: string; answers?: Record<string, string> } | null {
  const v = values.map((x) => x.trim());
  if (!v.length || v.some((x) => !x)) return null;
  if (v.length === 1) return { optionId: null, text: v[0]! };
  const text = v.map((x, i) => `q${i}: ${x}`).join("\n");
  if (v.length > MAX_ANSWER_KEYS) return { optionId: null, text };
  return { optionId: null, text, answers: Object.fromEntries(v.map((x, i) => [`q${i}`, x])) };
}

/**
 * 每个问题一组（m4-spec 5.7）：问题原文（有小标题的写在前面），选项是一排可按下的按钮（单选的按下一个、多选的可以按几个），
 * 选项的说明在悬停提示里；自己写的回答收在"其他…"后面，没有选项的问题直接给输入框。每个问题都回答了才能发。
 */
function QuestionGroups({ qs, pending, onSend }: { qs: readonly AskQuestion[]; pending: boolean; onSend: (body: NonNullable<ReturnType<typeof groupedResponse>>) => void }) {
  const [picked, setPicked] = useState<string[][]>(() => qs.map(() => []));
  const [own, setOwn] = useState<string[]>(() => qs.map(() => ""));
  const [ownOpen, setOwnOpen] = useState<boolean[]>(() => qs.map(() => false));
  const values = qs.map((q, i) => groupAnswer(q, picked[i] ?? [], own[i] ?? ""));
  const body = groupedResponse(values);
  const at = <T,>(list: T[], i: number, v: T): T[] => list.map((x, j) => (j === i ? v : x));
  const toggle = (i: number, q: AskQuestion, labelText: string) => {
    const cur = picked[i] ?? [];
    const next = q.multiSelect ? (cur.includes(labelText) ? cur.filter((x) => x !== labelText) : [...cur, labelText]) : cur[0] === labelText ? [] : [labelText];
    setPicked((p) => at(p, i, next));
    // 单选的：按了选项就不用自己写的
    if (!q.multiSelect) setOwn((o) => at(o, i, ""));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (body && !pending) onSend(body);
  };
  return (
    <form className="cv-qs" onSubmit={submit}>
      {qs.map((q, i) => {
        const showOwn = q.options.length === 0 || ownOpen[i] || !!own[i];
        return (
          <fieldset key={i} className="cv-q">
            <legend className="cv-q-text">
              {q.header && <span className="cv-q-head">{q.header}</span>}
              {q.question}
              {q.multiSelect && <span className="cv-q-multi">{tr.multi}</span>}
            </legend>
            {q.options.length > 0 && (
              <div className="cv-quick" role="group" aria-label={q.header ?? q.question}>
                {q.options.map((o) => {
                  const on = (picked[i] ?? []).includes(o.label);
                  return (
                    <Button
                      key={o.label}
                      size="sm"
                      className={on ? "cv-q-opt is-on" : "cv-q-opt"}
                      aria-pressed={on}
                      title={o.description ?? undefined}
                      onClick={() => toggle(i, q, o.label)}
                    >
                      {on && <Icon name="check" size="sm" />}
                      {o.label}
                    </Button>
                  );
                })}
                {!showOwn && (
                  <button type="button" className="link cv-req-other" onClick={() => setOwnOpen((x) => at(x, i, true))}>
                    {tr.other}
                  </button>
                )}
              </div>
            )}
            {showOwn && (
              <input
                className="input cv-q-own"
                value={own[i] ?? ""}
                placeholder={q.options.length ? tr.ownPlaceholder : tr.answerPlaceholder}
                aria-label={`${q.header ?? q.question}：${tr.answerPlaceholder}`}
                autoFocus={ownOpen[i] && !own[i]}
                onChange={(e) => {
                  const v = e.target.value;
                  setOwn((o) => at(o, i, v));
                  if (!q.multiSelect && v.trim()) setPicked((p) => at(p, i, []));
                }}
              />
            )}
          </fieldset>
        );
      })}
      <div className="approval-actions">
        <Button type="submit" variant="primary" disabled={!body || pending}>
          发送回答
        </Button>
        {!body && <span className="muted small">{tr.answerAll}</span>}
        {pending && <span className="muted small">正在提交…</span>}
      </div>
    </form>
  );
}

/** 请求所在的任务单：请求自己记了就用它的，没有就看 Agent 的。 */
function useRequestWorkOrder(r: Request): { id: string; text: string } | null {
  const agent = useAgent(r.agentId);
  const idx = useWorkOrderIndex();
  const id = dataString(requestData(r), "workOrderId") ?? agent.data?.workOrderId ?? null;
  if (!id) return null;
  const n = idx.numberOf(id);
  return { id, text: `${n !== null ? `#${n} ` : ""}${idx.byId.get(id)?.title ?? "任务单"}` };
}

/** 标题行里的 Agent："Agent「实现记住我」"整个是链接；在收件箱里是粗体正文色，悬停加下划线（样稿 inbox.html）。 */
function AgentRef({ agentId, plain }: { agentId: string; plain: boolean }) {
  const agent = useAgent(agentId);
  return (
    <a className={plain ? "plain" : "link"} href={links.agent(agentId)}>
      Agent「{agent.data?.title ?? "…"}」
    </a>
  );
}

/** 卡片在哪：Dot 的对话里、这个 Agent 自己的页面上（都是紧凑的一张），或者收件箱（多一行出处，时间在右上角）。 */
type Place = "conversation" | "agent" | "inbox";

const REVIEW_STATUS: Record<NonNullable<Request["autoReview"]>["status"], string> = {
  queued: "等待自动审核",
  reviewing: "正在自动审核",
  allowed: "自动审核决定批准一次",
  denied: "自动审核决定拒绝",
  manual: "旧版自动审核转人工记录",
  stale: "自动审核已失效",
};

/** 审核结果和实际回复状态分别显示；人工可以在审核期间直接处理请求。 */
export function ApprovalReviewDetails({ request: r }: { request: Request }) {
  const review = r.autoReview;
  if (!review) return null;
  const active = review.status === "queued" || review.status === "reviewing";
  const source = review.source ?? "independent";
  const native = source === "native_codex" || source === "native_claude";
  const sourceLabel = { independent: "独立模型", native_codex: "Codex 原生审核", native_claude: "Claude 原生审核", platform: "平台策略" }[source];
  const usage = source === "independent" ? review.usage : null;
  const reason = review.reason.trim() ? review.reason : review.status === "denied"
    ? source === "native_codex" || source === "native_claude" ? "原生审核已拒绝，未提供具体理由"
      : source === "platform" ? "平台已拒绝，未记录具体理由" : "审核已拒绝，未记录具体理由"
    : "";
  const statusLabel = r.kind === "spawn_approval" && review.status === "allowed" ? "自动审核决定允许本次派活"
    : r.kind === "spawn_approval" && review.status === "denied" ? "自动审核决定拒绝本次派活" : REVIEW_STATUS[review.status];
  return (
    <div className="cv-req-body" aria-label="自动审核记录">
      <p className="cv-req-hint" role="status">
        {statusLabel}
        {active && r.status === "pending" ? "；你也可以直接处理" : ""}
        {!native && r.answeredBy === "auto_review" && r.status === "answered" ? "；决定已提交，正在回复 Agent" : ""}
        {!native && r.answeredBy === "auto_review" && r.status === "resolved" && r.kind === "agent_approval" ? "；回复已送达" : ""}
        {native && r.status === "resolved" && r.answeredBy === "auto_review" && (review.status === "allowed" || review.status === "denied") ? "；原生审核已完成本次决定" : ""}
        {review.status === "denied" && r.status === "expired" && r.responseCapability === "not_resumable" ? "；无法安全回复，未发送工具答复" : ""}
      </p>
      {reason && <p className="approval-why msg-text">{reason}</p>}
      <details className="fold">
        <summary>审核详情</summary>
        <dl className="kv fold-body">
          <dt>审核来源</dt><dd>{sourceLabel}</dd>
          {review.model && <><dt>审核模型</dt><dd><code>{review.model.provider}/{review.model.modelId}</code></dd></>}
          <dt>开始排队</dt><dd><When iso={review.requestedAt} /></dd>
          {review.startedAt && <><dt>开始审核</dt><dd><When iso={review.startedAt} /></dd></>}
          {review.completedAt && <><dt>审核结束</dt><dd><When iso={review.completedAt} /></dd></>}
          {usage && <>
            <dt>模型用量</dt><dd>输入 {usage.input} · 输出 {usage.output} · 缓存读取 {usage.cacheRead} · 缓存写入 {usage.cacheWrite} token</dd>
            <dt>审核花费</dt><dd>{usage.costUsd === null ? "未知（未取得可计价费用）" : `$${usage.costUsd.toFixed(6)}`}</dd>
          </>}
          <dt>策略摘要</dt><dd className="mono">{review.policyHash}</dd>
          <dt>请求摘要</dt><dd className="mono">{review.requestHash}</dd>
        </dl>
      </details>
    </div>
  );
}

/** 卡片在页面上的 id（抽屉里的"去处理"按它滚到对话里的那张卡）。 */
export function requestDomId(requestId: string): string {
  return `request-${requestId}`;
}

/**
 * 一张等你处理的请求卡。`inDotId`（可选）：卡片放在这个 Dot 自己的对话里时传它的 id，卡片是紧凑的样子。
 * 放在请求所属的 Agent 自己的页面上时（按当前路由认）也是紧凑的，标题写"这个 Agent"，不链到自己。
 */
function StandardRequestCard({ request: r, inDotId }: { request: Request; inDotId?: string }) {
  const ui = responseUi(r);
  const route = useRoute();
  const dots = useDots();
  const agent = useAgent(r.agentId);
  const wo = useRequestWorkOrder(r);
  const ws = useWorkspaceInfo(agent.data?.workspaceId ?? null);
  const [text, setText] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  // 定时任务的申请：点了"拒绝"但没写理由时，打开理由框并提示（m5-spec 11.2：拒绝要写理由）
  const [reasonAsked, setReasonAsked] = useState(false);
  // 回答框和附言框不会同时出现（一个给提问，一个给审批），共用一个随内容长高的 ref
  const textRef = useAutoGrow(text);
  const respond = useCommand((a: { optionId?: string; text?: string }) => commands.requestRespond(r.id, a), {
    invalidate: () => [qk.requests({ status: "pending" })],
  });
  // 一组一组的回答带 answers（m4-spec 5.7）
  const respondGroups = useCommand((body: NonNullable<ReturnType<typeof groupedResponse>>) => commands.requestRespond(r.id, body), {
    invalidate: () => [qk.requests({ status: "pending" })],
  });
  // 批准定时任务的申请：照申请原样建（改了再批走预填的表单）
  const approveSchedule = useCommand(() => commands.scheduleApprove(r.id), {
    invalidate: () => [qk.requests({ status: "pending" }), qk.schedules()],
  });
  const place: Place = inDotId ? "conversation" : route.page === "agents" && !!r.agentId && route.agentId === r.agentId ? "agent" : "inbox";
  const inbox = place === "inbox";
  const note = text.trim() ? text.trim() : undefined;
  const cap = r.responseCapability;
  const pending = r.status === "pending";
  const question = isQuestion(r);
  const cmd = r.kind === "agent_approval" ? approvalCommand(r) : null;
  const claude = claudeApprovalOf(r);
  const claudeTarget = claude?.target && claude.target.label !== "命令" ? claude.target : null;
  const qs = question ? askQuestionsOf(r) : [];
  const grouped = answersByGroup(qs);
  const showNote = noteOpen || !!text;
  // 提问的回复框：没有快捷回答时一直在；有快捷回答时点了"其他回答…"（或已经写了字）才出来
  const showReply = ui.options.length === 0 || showNote;
  const d = requestData(r);
  const dotName = dots.data?.items.find((x) => x.id === r.dotId)?.name ?? null;
  // 标题里已经写了 Dot 的种类（"文档管家在问你""前后端管家想派出…"）
  const dotInTitle = r.kind === "dot_question" || r.kind === "spawn_approval" || r.kind === "info_approval" || r.kind === "schedule_request";
  const scheduleReq = r.kind === "schedule_request";
  // 照申请这样批不了（比如一次性的时间已经过去了）：批准置灰，说明在 ScheduleRequestDetails 里（审查 F-SC-4）
  const schedulePreview = useScheduleRequestPreview(scheduleReq ? r : null);
  const scheduleBlocked = scheduleReq && r.status === "pending" ? scheduleRequestBlocked(schedulePreview.data) : null;

  const agentRef = r.agentId ? place === "agent" ? "这个 Agent " : <AgentRef agentId={r.agentId} plain={inbox} /> : "Agent";
  let who: ReactNode;
  if (r.kind === "agent_approval" && r.agentId)
    who = (
      <>
        {agentRef}
        {claude ? claudeToolWhat(claude.toolName).action : approvalAction(r.title, !!cmd?.command)}
      </>
    );
  else if (r.kind === "agent_question" && r.agentId) who = <>{agentRef}在问你</>;
  else if (r.kind === "dot_question" && r.dotId)
    who = (
      <>
        <DotName dotId={r.dotId} />
        在问你
      </>
    );
  else if (r.kind === "spawn_approval" && r.dotId) {
    const title = dataString(d, "title");
    who = (
      <>
        <DotName dotId={r.dotId} />
        {/* Agent 自己的页上：概况卡片就在上面，写"这个 Agent"，联网不联网概况里写了 */}
        {place === "agent" ? (
          "想派出这个 Agent"
        ) : (
          <>
            想派出{spawnNetwork(d) ? "一个联网的 " : " "}
            {r.agentId ? <AgentRef agentId={r.agentId} plain={inbox} /> : <>Agent{title ? `「${title}」` : ""}</>}
          </>
        )}
      </>
    );
  } else if (r.kind === "info_approval" && r.dotId) {
    const infoTaskId = infoApprovalOf(r).infoTaskId;
    who = (
      <>
        <DotName dotId={r.dotId} />
        想
        {infoTaskId ? (
          <a className={inbox ? "plain" : "link"} href={links.infoTask(infoTaskId)}>
            联网搜集信息
          </a>
        ) : (
          "联网搜集信息"
        )}
      </>
    );
  } else if (r.kind === "schedule_request" && r.dotId) {
    const title = dataString(d, "title");
    who = (
      <>
        <DotName dotId={r.dotId} />
        申请定时任务{title ? `「${title}」` : ""}
      </>
    );
  } else if (place === "conversation" && r.agentId)
    // 其他种类带着 Agent 的：对话里没有出处那一行，Agent 的链接放在标题前面（收件箱里在出处行）
    who = (
      <>
        {agentRef}：{r.title}
      </>
    );
  else who = r.title;

  // 标题行的悬停提示：完整的标题、时间、任务单、阻塞与否（紧凑的卡片上不另占地方）
  const headTip = [
    r.title,
    `${friendlyTime(r.createdAt)} 发来`,
    !inbox && wo ? `任务单 ${wo.text}` : null,
    !inbox && r.dotId && r.dotId !== inDotId && dotName && !dotInTitle ? `Dot：${dotName}` : null,
    claude?.why ? `原因：${claude.why}` : null,
    r.isBlocking ? "阻塞中：Agent 停在这里，等你处理完才往下走" : null,
  ]
    .filter(Boolean)
    .join("\n");

  // 命令的悬停提示：运行目录和工作区（样稿：目录、工作区不另占一行）
  const cmdTip = cmd
    ? [cmd.cwd ? `运行目录：${cmd.cwd}` : null, ws ? `工作区：${ws.name}` : null, ws && !cmd.cwd ? `目录：${ws.path}` : null].filter(Boolean).join("\n") ||
      undefined
    : undefined;

  // 请求原文：能处理时从"…"菜单里打开；处理过的卡片没有菜单，直接折在卡片里
  const nativeShown = r.kind === "agent_approval" && r.nativeParams !== null && Object.keys(rec(r.nativeParams)).length > 0;
  const genericBody = r.body && !question && !["agent_approval", "info_approval", "dot_proposal", "spawn_approval", "schedule_request"].includes(r.kind);
  // Claude 的审批四个选项都放按钮（m4-spec 5.7、11.2）；别的照旧：批准、拒绝放按钮，其余进"…"菜单
  const { buttons, more } = claude ? { buttons: ui.options, more: [] } : splitDecisions(ui.options);
  const firstApprove = buttons.find((o) => o.tone === "approve")?.id;
  const canAct = !question && (ui.canRespond || (r.kind === "dot_proposal" && pending));
  const send = (o: ResponseOption) => {
    if (scheduleReq && o.tone === "reject" && !note) {
      setNoteOpen(true);
      setReasonAsked(true);
      return;
    }
    respond.mutate({ optionId: o.id, text: ui.allowText ? note : undefined });
  };
  const acting = respond.isPending || approveSchedule.isPending;
  const menu: MenuEntry[] = [
    ...(ui.canRespond ? more.map((o): MenuEntry => ({ label: decisionLabel(o), disabled: respond.isPending, onSelect: () => send(o) })) : []),
    ui.canRespond && more.length > 0 && ((ui.allowText && !showNote) || nativeShown) && "separator",
    ui.canRespond && ui.allowText && !showNote && {
        label: r.kind === "dot_proposal" ? "写不建的理由" : scheduleReq ? "写拒绝的理由" : "附一句说明",
        icon: "message",
        onSelect: () => setNoteOpen(true),
      },
    nativeShown && { label: rawOpen ? "收起请求原文" : "看请求原文", icon: "file", onSelect: () => setRawOpen((v) => !v) },
  ];
  const hasMenu = menu.some((x) => !!x && x !== "separator");

  // 收件箱里的出处：标题里没写到 Dot 的，前面写 Dot；任务单是蓝色链接（样稿 inbox.html）
  const ctxDot = inbox && !!r.dotId && !dotInTitle;
  const ctxAgent = inbox && !!r.agentId && !["agent_approval", "agent_question", "spawn_approval"].includes(r.kind);

  return (
    <section id={requestDomId(r.id)} className={`card approval cv-req is-${place}${pending ? "" : " is-done"}`} aria-label={stateText(r)}>
      <div className="approval-head" title={headTip}>
        <StatusDot kind={pending ? "wait" : statusDotKind(r.status)} title={label(requestStatus, r.status)} />
        {(!inbox || !pending) && <span className="st-text">{stateText(r)}</span>}
        {inbox ? <strong className="who">{who}</strong> : <span className="who">{who}</span>}
        {inbox && (
          <span className="time">
            <When iso={r.createdAt} />
          </span>
        )}
      </div>
      {inbox && (ctxDot || ctxAgent || wo) && (
        <div className="approval-ctx">
          {ctxDot && <DotLink dotId={r.dotId} />}
          {ctxAgent && <AgentRef agentId={r.agentId!} plain />}
          {wo && (
            <a className="link cv-req-wo" href={links.workOrder(wo.id)}>
              {wo.text}
            </a>
          )}
        </div>
      )}

      {cmd && (
        <>
          {cmd.reason && <p className="approval-why msg-text">{cmd.reason}</p>}
          {cmd.command && (
            <pre className="cmd" title={cmdTip}>
              <span className="p">$</span>
              {cmd.command}
            </pre>
          )}
          {claudeTarget && (
            <pre className="cmd">
              <span className="p">{claudeTarget.label}</span>
              {claudeTarget.value}
            </pre>
          )}
          {cmd.rest && <p className="approval-why msg-text">{cmd.rest}</p>}
          {claude?.blockedPath && <p className="cv-req-hint">{tr.blockedPath(claude.blockedPath)}</p>}
        </>
      )}
      {question && !(grouped && ui.canRespond) && <p className="cv-req-quote msg-text">{r.body}</p>}
      {genericBody && <p className="approval-why msg-text">{r.body}</p>}
      {(r.kind === "dot_proposal" ||
        r.kind === "info_approval" ||
        r.kind === "spawn_approval" ||
        r.kind === "workspace_request" ||
        r.kind === "command_config_approval" ||
        scheduleReq ||
        (nativeShown && (rawOpen || !canAct))) && (
        <div className="cv-req-body">
          {r.kind === "dot_proposal" && <ProposalDetails r={r} />}
          {r.kind === "info_approval" && <InfoApprovalDetails r={r} />}
          {r.kind === "spawn_approval" && <SpawnDetails r={r} onAgentPage={place === "agent"} />}
          {r.kind === "workspace_request" && <WorkspaceDetails r={r} />}
          {r.kind === "command_config_approval" && <CommandConfigDetails r={r} />}
          {scheduleReq && <ScheduleRequestDetails r={r} />}
          {nativeShown && (rawOpen || !canAct) && <JsonFold value={r.nativeParams} summary={<>请求原文 {r.nativeMethod && <code>{r.nativeMethod}</code>}</>} />}
        </div>
      )}
      <ApprovalReviewDetails request={r} />
      {(cap === "message" || cap === "not_resumable") && (
        <p className="cv-req-cap">
          {label(responseCapability, cap)}
          {cap === "not_resumable" && r.notResumableReason ? `：${r.notResumableReason}` : ""}
        </p>
      )}

      {ui.canRespond && question && grouped && (
        <div className="cv-req-answer">
          <QuestionGroups qs={qs} pending={respondGroups.isPending} onSend={(body) => respondGroups.mutate(body)} />
        </div>
      )}
      {ui.canRespond && question && !grouped && (
        <div className="cv-req-answer">
          {ui.options.length > 0 && (
            <div className="cv-quick" role="group" aria-label="快捷回答">
              {ui.options.map((o) => (
                <Button key={o.id} disabled={respond.isPending} onClick={() => respond.mutate({ optionId: o.id, text: note })}>
                  {o.label}
                </Button>
              ))}
              {!showReply && (
                <button type="button" className="link cv-req-other" onClick={() => setNoteOpen(true)}>
                  其他回答…
                </button>
              )}
            </div>
          )}
          {showReply && (
            <div className="cv-reply">
              <textarea
                ref={textRef}
                rows={1}
                value={text}
                placeholder={`${ui.textLabel}…`}
                aria-label={ui.textLabel}
                autoFocus={noteOpen}
                onChange={(e) => setText(e.target.value)}
              />
              <Button variant={ui.options.length ? "outline" : "primary"} disabled={respond.isPending || !note} onClick={() => respond.mutate({ text: note })}>
                发送回答
              </Button>
            </div>
          )}
        </div>
      )}
      {canAct && (
        <>
          {ui.canRespond && ui.allowText && showNote && (
            <label className="field cv-req-text">
              <span>{ui.textLabel}</span>
              <textarea ref={textRef} rows={2} value={text} autoFocus={noteOpen} onChange={(e) => setText(e.target.value)} />
            </label>
          )}
          {scheduleReq && reasonAsked && !note && <p className="cv-req-hint is-danger">拒绝要写一句理由（会告诉 Dot），写好再点“拒绝”。</p>}
          <div className="approval-actions">
            {r.kind === "dot_proposal" && pending && (
              <ButtonLink variant="primary" href={links.newDot({ proposal: r.id })} title="打开预填好的新建 Dot 表单，模型和密钥由你选">
                按建议创建
              </ButtonLink>
            )}
            {scheduleReq && ui.canRespond && (
              <>
                <Button
                  variant={scheduleBlocked ? "outline" : "primary"}
                  disabled={acting || !!scheduleBlocked}
                  onClick={() => approveSchedule.mutate()}
                  title={scheduleBlocked ?? "照申请原样建这个定时任务"}
                >
                  批准
                </Button>
                <ButtonLink variant={scheduleBlocked ? "primary" : undefined} href={links.approveSchedule(r.id)} title="打开照申请预填好的表单，改了再批">
                  改了再批
                </ButtonLink>
              </>
            )}
            {ui.canRespond &&
              buttons.map((o) => (
                <Button
                  key={o.id}
                  variant={r.kind !== "dot_proposal" && o.id === firstApprove ? "primary" : "outline"}
                  disabled={acting}
                  title={buttonTitle(o, claude)}
                  onClick={() => send(o)}
                >
                  {r.kind === "spawn_approval" && o.id === firstApprove ? tr.approveSpawn : decisionLabel(o)}
                </Button>
              ))}
            {hasMenu && <Menu items={menu} label="更多选项" align="left" size="sm" />}
            {acting && <span className="muted small">正在提交…</span>}
          </div>
          {r.kind === "dot_proposal" && pending && <p className="cv-req-hint">按建议创建会打开预填好的新建 Dot 表单，模型和密钥由你选。</p>}
        </>
      )}
      {question && respond.isPending && <p className="cv-req-hint">正在提交…</p>}
      <ErrorBox error={respond.error ?? respondGroups.error ?? approveSchedule.error} />
    </section>
  );
}

export function RequestCard(props: { request: Request; inDotId?: string }) {
  if (props.request.kind === "builtin_suggestion") return <BuiltinSuggestionCard request={props.request} />;
  return props.request.kind === "workflow_approval" ? <WorkflowApprovalCard request={props.request} /> : <StandardRequestCard {...props} />;
}
