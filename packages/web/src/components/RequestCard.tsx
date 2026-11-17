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
// 样子在 styles/conversation.css（cv-req）和 base.css 的 .approval。
import { useState } from "react";
import type { ReactNode } from "react";
import type { AgentPreset, Request } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { useAgent, useDots, useProjects, useSettings, useWorkspaces } from "../api/queries.ts";
import { RUN_ON_LABEL, runOnOf, runOnText } from "../lib/checkRunOn.ts";
import { dotNameProblem } from "../lib/dotName.ts";
import { dataString, dotProposalOf, infoApprovalOf, requestData, responseUi } from "../lib/requests.ts";
import type { ResponseOption } from "../lib/requests.ts";
import { links, useRoute } from "../lib/router.ts";
import { statusDotKind } from "../lib/status.ts";
import { useAutoGrow } from "../lib/useAutoGrow.ts";
import {
  commandConfigKind,
  infoMode,
  label,
  networkMeaning,
  preset as presetLabel,
  presetMeaning,
  requestStatus,
  responseCapability,
  workspaceKind,
} from "../i18n/zh.ts";
import { useWorkOrderIndex } from "../pages/dots/drawer/workOrderIndex.ts";
import { When } from "../pages/dots/When.tsx";
import { friendlyTime } from "../pages/dots/time.ts";
import { Button, ButtonLink } from "./Button.tsx";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";
import { DotLink, DotName, ProjectName } from "./links.tsx";
import { Menu } from "./Menu.tsx";
import type { MenuEntry } from "./Menu.tsx";
import { StatusDot, Tag } from "./Status.tsx";
import { ErrorBox, JsonFold } from "./ui.tsx";

const PRESETS: readonly string[] = ["read_only", "workspace_write", "full_access"];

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
}

function useWorkspaceInfo(workspaceId: string | null): WorkspaceInfo | null {
  const workspaces = useWorkspaces();
  const projects = useProjects();
  if (!workspaceId) return null;
  const ws = workspaces.data?.items.find((w) => w.id === workspaceId);
  if (!ws) return null;
  const project = projects.data?.items.find((p) => p.id === ws.projectId);
  const extra = ws.kind === "worktree" ? (ws.shortName ?? ws.branch) : null;
  return { name: `${project?.name ?? label(workspaceKind, ws.kind)}${extra ? ` · ${extra}` : ""}`, path: ws.path };
}

/** 目录的最后一段（找不到工作区时只给目录，用它当名字，全路径放进悬停提示）。 */
function baseName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

/**
 * 派活批准（样稿 inbox.html 的第三张卡）：要做的事、权限标签，下面一行联网（或完全访问）的后果；
 * 工作区、权限的详细含义收在"说明"里，任务简报收在"任务简报"里，两个折叠块并排一行。
 */
function SpawnDetails({ r }: { r: Request }) {
  const d = requestData(r);
  const p = dataString(d, "preset");
  const network = d.network === true;
  const brief = dataString(d, "brief");
  const path = dataString(d, "workspacePath");
  const ws = useWorkspaceInfo(dataString(d, "workspaceId"));
  const wsName = ws?.name ?? (path ? baseName(path) : null);
  const wsPath = ws?.path ?? path;
  const presetNote = p && p !== "full_access" && PRESETS.includes(p) ? presetMeaning[p as AgentPreset] : null;
  return (
    <>
      <dl className="kv">
        {r.body && (
          <>
            <dt>要做的事</dt>
            <dd className="msg-text">{r.body}</dd>
          </>
        )}
        <dt>权限</dt>
        {/* "说明""任务简报"两个折叠块跟在权限标签后面，不另占一行；展开的那个换到下一行占满 */}
        <dd className="cv-req-perm">
          <Tag tone={p === "full_access" ? "danger" : undefined}>{p ? label(presetLabel, p) : "—"}</Tag>
          {network ? <Tag>联网</Tag> : <Tag>不联网</Tag>}
          {(wsName || presetNote) && (
            <details className="fold">
              <summary>说明</summary>
              <div className="fold-body cv-req-explain">
                {wsName && (
                  <p>
                    工作区：<span title={wsPath ? `目录：${wsPath}` : undefined}>{wsName}</span>
                  </p>
                )}
                {presetNote && (
                  <p>
                    {label(presetLabel, p)}：{presetNote}
                  </p>
                )}
              </div>
            </details>
          )}
          {brief && (
            <details className="fold">
              <summary>任务简报</summary>
              <div className="fold-body msg-text">{brief}</div>
            </details>
          )}
        </dd>
      </dl>
      {p === "full_access" && (
        <Note danger>
          <strong>完全访问：</strong>
          {presetMeaning.full_access}
        </Note>
      )}
      {network && <Note icon="globe">{networkMeaning}</Note>}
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

/**
 * Agent 审批里的命令、运行目录和理由：先看原始请求（codex 的 command、cwd、reason），再看正文里
 * "命令：…""目录：…""原因：…"这几行（adapter-codex 写的）；标题是"运行 <命令>"、正文第一段就是命令的也认。
 */
export function approvalCommand(r: Pick<Request, "title" | "body" | "nativeParams">): ApprovalCommand {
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
  if (r.status !== "pending") return label(requestStatus, r.status);
  if (isQuestion(r)) return "等你回答";
  if (r.kind === "dot_proposal") return "等你决定";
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
    case "agent_approval":
      if (r.title.startsWith("运行") && approvalCommand(r).command) return "等你批准一条命令";
      return `等你批准${APPROVAL_WHAT[r.title] ?? `：${r.title}`}`;
    case "agent_question":
    case "dot_question":
      return "在问你一个问题";
    case "spawn_approval":
      return "等你批准派出";
    case "workspace_request":
      return "等你批准工作区";
    case "command_config_approval":
      return "等你批准命令配置";
    case "info_approval":
      return "等你批准联网搜集";
    case "dot_proposal":
      return "等你决定要不要建新 Dot";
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

/** 卡片在页面上的 id（抽屉里的"去处理"按它滚到对话里的那张卡）。 */
export function requestDomId(requestId: string): string {
  return `request-${requestId}`;
}

/**
 * 一张等你处理的请求卡。`inDotId`（可选）：卡片放在这个 Dot 自己的对话里时传它的 id，卡片是紧凑的样子。
 * 放在请求所属的 Agent 自己的页面上时（按当前路由认）也是紧凑的，标题写"这个 Agent"，不链到自己。
 */
export function RequestCard({ request: r, inDotId }: { request: Request; inDotId?: string }) {
  const ui = responseUi(r);
  const route = useRoute();
  const dots = useDots();
  const agent = useAgent(r.agentId);
  const wo = useRequestWorkOrder(r);
  const ws = useWorkspaceInfo(agent.data?.workspaceId ?? null);
  const [text, setText] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  // 回答框和附言框不会同时出现（一个给提问，一个给审批），共用一个随内容长高的 ref
  const textRef = useAutoGrow(text);
  const respond = useCommand((a: { optionId?: string; text?: string }) => commands.requestRespond(r.id, a), {
    invalidate: () => [qk.requests({ status: "pending" })],
  });
  const place: Place = inDotId ? "conversation" : route.page === "agents" && !!r.agentId && route.agentId === r.agentId ? "agent" : "inbox";
  const inbox = place === "inbox";
  const note = text.trim() ? text.trim() : undefined;
  const cap = r.responseCapability;
  const pending = r.status === "pending";
  const question = isQuestion(r);
  const cmd = r.kind === "agent_approval" ? approvalCommand(r) : null;
  const showNote = noteOpen || !!text;
  // 提问的回复框：没有快捷回答时一直在；有快捷回答时点了"其他回答…"（或已经写了字）才出来
  const showReply = ui.options.length === 0 || showNote;
  const d = requestData(r);
  const dotName = dots.data?.items.find((x) => x.id === r.dotId)?.name ?? null;
  // 标题里已经写了 Dot 的种类（"文档管家在问你""前后端管家想派出…"）
  const dotInTitle = r.kind === "dot_question" || r.kind === "spawn_approval" || r.kind === "info_approval";

  const agentRef = r.agentId ? place === "agent" ? "这个 Agent " : <AgentRef agentId={r.agentId} plain={inbox} /> : "Agent";
  let who: ReactNode;
  if (r.kind === "agent_approval" && r.agentId)
    who = (
      <>
        {agentRef}
        {approvalAction(r.title, !!cmd?.command)}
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
        想派出{d.network === true ? "一个联网的 " : " "}
        {r.agentId && place !== "agent" ? <AgentRef agentId={r.agentId} plain={inbox} /> : <>Agent{title ? `「${title}」` : ""}</>}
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
  const genericBody = r.body && !question && !["agent_approval", "info_approval", "dot_proposal", "spawn_approval"].includes(r.kind);
  const { buttons, more } = splitDecisions(ui.options);
  const firstApprove = buttons.find((o) => o.tone === "approve")?.id;
  const canAct = !question && (ui.canRespond || (r.kind === "dot_proposal" && pending));
  const send = (o: ResponseOption) => respond.mutate({ optionId: o.id, text: ui.allowText ? note : undefined });
  const menu: MenuEntry[] = [
    ...(ui.canRespond ? more.map((o): MenuEntry => ({ label: decisionLabel(o), disabled: respond.isPending, onSelect: () => send(o) })) : []),
    ui.canRespond && more.length > 0 && ((ui.allowText && !showNote) || nativeShown) && "separator",
    ui.canRespond && ui.allowText && !showNote && { label: r.kind === "dot_proposal" ? "写不建的理由" : "附一句说明", icon: "message", onSelect: () => setNoteOpen(true) },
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
          {cmd.rest && <p className="approval-why msg-text">{cmd.rest}</p>}
        </>
      )}
      {question && <p className="cv-req-quote msg-text">{r.body}</p>}
      {genericBody && <p className="approval-why msg-text">{r.body}</p>}
      {(r.kind === "dot_proposal" ||
        r.kind === "info_approval" ||
        r.kind === "spawn_approval" ||
        r.kind === "workspace_request" ||
        r.kind === "command_config_approval" ||
        (nativeShown && (rawOpen || !canAct))) && (
        <div className="cv-req-body">
          {r.kind === "dot_proposal" && <ProposalDetails r={r} />}
          {r.kind === "info_approval" && <InfoApprovalDetails r={r} />}
          {r.kind === "spawn_approval" && <SpawnDetails r={r} />}
          {r.kind === "workspace_request" && <WorkspaceDetails r={r} />}
          {r.kind === "command_config_approval" && <CommandConfigDetails r={r} />}
          {nativeShown && (rawOpen || !canAct) && <JsonFold value={r.nativeParams} summary={<>请求原文 {r.nativeMethod && <code>{r.nativeMethod}</code>}</>} />}
        </div>
      )}
      {(cap === "message" || cap === "not_resumable") && (
        <p className="cv-req-cap">
          {label(responseCapability, cap)}
          {cap === "not_resumable" && r.notResumableReason ? `：${r.notResumableReason}` : ""}
        </p>
      )}

      {ui.canRespond && question && (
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
          <div className="approval-actions">
            {r.kind === "dot_proposal" && pending && (
              <ButtonLink variant="primary" href={links.newDot({ proposal: r.id })} title="打开预填好的新建 Dot 表单，模型和密钥由你选">
                按建议创建
              </ButtonLink>
            )}
            {ui.canRespond &&
              buttons.map((o) => (
                <Button
                  key={o.id}
                  variant={r.kind !== "dot_proposal" && o.id === firstApprove ? "primary" : "outline"}
                  disabled={respond.isPending}
                  title={decisionLabel(o) !== o.label ? o.label : undefined}
                  onClick={() => send(o)}
                >
                  {decisionLabel(o)}
                </Button>
              ))}
            {hasMenu && <Menu items={menu} label="更多选项" align="left" size="sm" />}
            {respond.isPending && <span className="muted small">正在提交…</span>}
          </div>
          {r.kind === "dot_proposal" && pending && <p className="cv-req-hint">按建议创建会打开预填好的新建 Dot 表单，模型和密钥由你选。</p>}
        </>
      )}
      {question && respond.isPending && <p className="cv-req-hint">正在提交…</p>}
      <ErrorBox error={respond.error} />
    </section>
  );
}
