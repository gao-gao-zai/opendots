// SPDX-License-Identifier: GPL-3.0-or-later
// 一条等你处理的请求（m1-spec 2.3、D-135、D-161）：对话页、收件箱、Agent 页共用，按种类显示内容和回复方式。
// 样子照设计稿的审批卡（dot.html、inbox.html）：头上一行"等你批准 · Agent「…」想运行一条命令 · 时间"，
// 下面是理由、命令（只出现一次，运行目录在悬停提示里）、批准和拒绝；提问是原话加快捷回答和回复框。
// 有快捷回答的提问，自己写的回答收在"其他回答…"后面（不和对话页底部的输入框抢眼）；没有快捷回答的直接给回复框。
// 回答框、附言框不带拖拽角，随内容长高（lib/useAutoGrow.ts）。任务单引用是蓝色链接（cv-req-wo）。
// 样子在 styles/conversation.css（cv-req）和 base.css 的 .approval。
import { useState } from "react";
import type { ReactNode } from "react";
import type { AgentPreset, Request } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { useAgent, useSettings } from "../api/queries.ts";
import { RUN_ON_LABEL, runOnOf, runOnText } from "../lib/checkRunOn.ts";
import { dotNameProblem } from "../lib/dotName.ts";
import { dataString, dotProposalOf, infoApprovalOf, requestData, responseUi } from "../lib/requests.ts";
import type { ResponseOption } from "../lib/requests.ts";
import { links } from "../lib/router.ts";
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
} from "../i18n/zh.ts";
import { useWorkOrderIndex } from "../pages/dots/drawer/workOrderIndex.ts";
import { When } from "../pages/dots/When.tsx";
import { Button, ButtonLink } from "./Button.tsx";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";
import { AgentLink, DotLink, DotName, InfoTaskLink, ProjectName } from "./links.tsx";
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

function SpawnDetails({ r }: { r: Request }) {
  const d = requestData(r);
  const p = dataString(d, "preset");
  const network = d.network === true;
  const brief = dataString(d, "brief");
  const path = dataString(d, "workspacePath");
  return (
    <>
      <dl className="kv">
        {dataString(d, "title") && (
          <>
            <dt>任务</dt>
            <dd>{dataString(d, "title")}</dd>
          </>
        )}
        {r.body && (
          <>
            <dt>要做的事</dt>
            <dd className="msg-text">{r.body}</dd>
          </>
        )}
        <dt>权限</dt>
        <dd>
          <Tag tone={p === "full_access" ? "danger" : undefined}>{p ? label(presetLabel, p) : "—"}</Tag>
          {network ? <Tag>联网</Tag> : <Tag>不联网</Tag>}
        </dd>
        {(path || dataString(d, "workspaceId")) && (
          <>
            <dt>工作区</dt>
            <dd>
              <code title={dataString(d, "workspaceId") ?? undefined}>{path ?? dataString(d, "workspaceId")}</code>
            </dd>
          </>
        )}
      </dl>
      {p === "full_access" && (
        <Note danger>
          <strong>完全访问：</strong>
          {presetMeaning.full_access}
        </Note>
      )}
      {p && p !== "full_access" && PRESETS.includes(p) && <Note icon="shield">{presetMeaning[p as AgentPreset]}</Note>}
      {network && <Note icon="globe">{networkMeaning}</Note>}
      {brief && (
        <details className="fold">
          <summary>任务简报</summary>
          <div className="fold-body msg-text">{brief}</div>
        </details>
      )}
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

/** 联网信息搜集要你批准（m2-spec 4.2）：发起的 Dot、问题全文、发起时启用的搜索来源和 MCP 服务。 */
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
      <p className="cv-req-label">问题全文（批准后，搜索词和抓取的网址都从这里来，会发给下面的来源）：</p>
      <pre className="ext-block">{a.question}</pre>
      <dl className="kv">
        <dt>发起的 Dot</dt>
        <dd><DotLink dotId={r.dotId} /></dd>
        {a.mode && (
          <>
            <dt>模式</dt>
            <dd>{label(infoMode, a.mode)}</dd>
          </>
        )}
        <dt>搜索来源{a.searchSources ? "" : fromSettings}</dt>
        <dd><SourceList names={search} /></dd>
        <dt>MCP 服务{a.mcpServers ? "" : fromSettings}</dt>
        <dd><SourceList names={mcp} /></dd>
        {a.infoTaskId && (
          <>
            <dt>任务</dt>
            <dd><InfoTaskLink infoTaskId={a.infoTaskId} /></dd>
          </>
        )}
      </dl>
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

/** Agent 请求所在的任务单（请求本身没记，看 Agent 的）。 */
function AgentWorkOrder({ agentId }: { agentId: string }) {
  const agent = useAgent(agentId);
  const woId = agent.data?.workOrderId ?? null;
  return woId ? <WorkOrderRef workOrderId={woId} /> : null;
}

/** "#12 登录页加记住我"，链到任务单（在对话页里点了在抽屉里打开）。 */
function WorkOrderRef({ workOrderId }: { workOrderId: string }) {
  const idx = useWorkOrderIndex();
  const wo = idx.byId.get(workOrderId);
  const n = idx.numberOf(workOrderId);
  return (
    <a className="link cv-req-wo" href={links.workOrder(workOrderId)}>
      {n !== null ? `#${n} ` : ""}
      {wo?.title ?? "任务单"}
    </a>
  );
}

function optionVariant(o: ResponseOption, firstApprove: string | undefined): "primary" | "outline" {
  return o.tone === "approve" && o.id === firstApprove ? "primary" : "outline";
}

/**
 * 一张等你处理的请求卡。`inDotId`（可选）：卡片放在这个 Dot 自己的对话里时传它的 id，卡上就不再重复写 Dot 的名字。
 */
export function RequestCard({ request: r, inDotId }: { request: Request; inDotId?: string }) {
  const ui = responseUi(r);
  const [text, setText] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  // 回答框和附言框不会同时出现（一个给提问，一个给审批），共用一个随内容长高的 ref
  const textRef = useAutoGrow(text);
  const respond = useCommand((a: { optionId?: string; text?: string }) => commands.requestRespond(r.id, a), {
    invalidate: () => [qk.requests({ status: "pending" })],
  });
  const note = text.trim() ? text.trim() : undefined;
  const cap = r.responseCapability;
  const pending = r.status === "pending";
  const question = isQuestion(r);
  const cmd = r.kind === "agent_approval" ? approvalCommand(r) : null;
  const woId = dataString(requestData(r), "workOrderId");
  const firstApprove = ui.options.find((o) => o.tone === "approve")?.id;
  const showNote = noteOpen || !!text;
  // 提问的回复框：没有快捷回答时一直在；有快捷回答时点了"其他回答…"（或已经写了字）才出来
  const showReply = ui.options.length === 0 || showNote;

  let who: ReactNode;
  if (r.kind === "agent_approval" && r.agentId)
    who = (
      <>
        Agent「<AgentLink agentId={r.agentId} />」{approvalAction(r.title, !!cmd?.command)}
      </>
    );
  else if (r.kind === "agent_question" && r.agentId)
    who = (
      <>
        Agent「<AgentLink agentId={r.agentId} />」在问你
      </>
    );
  else if (r.kind === "dot_question" && r.dotId)
    who = (
      <>
        <DotName dotId={r.dotId} />
        在问你
      </>
    );
  else who = r.title;

  const nativeShown = r.kind === "agent_approval" && r.nativeParams !== null && Object.keys(rec(r.nativeParams)).length > 0;
  const genericBody = r.body && !question && !["agent_approval", "info_approval", "dot_proposal", "spawn_approval"].includes(r.kind);

  return (
    <section className={`card approval cv-req${pending ? "" : " is-done"}`} aria-label={stateText(r)}>
      <div className="approval-head">
        <StatusDot kind={pending ? "wait" : statusDotKind(r.status)} title={label(requestStatus, r.status)} />
        <span className="st-text">{stateText(r)}</span>
        <span className="who" title={r.title}>
          {who}
        </span>
        {r.isBlocking && <Tag>阻塞中</Tag>}
        <span className="time">
          <When iso={r.createdAt} />
        </span>
      </div>
      <div className="approval-ctx">
        {r.dotId && r.dotId !== inDotId && r.kind !== "dot_question" && <DotLink dotId={r.dotId} />}
        {r.agentId && r.kind !== "agent_approval" && r.kind !== "agent_question" && r.kind !== "spawn_approval" && <AgentLink agentId={r.agentId} />}
        {woId ? <WorkOrderRef workOrderId={woId} /> : r.agentId ? <AgentWorkOrder agentId={r.agentId} /> : null}
      </div>

      {cmd && (
        <>
          {cmd.reason && <p className="approval-why msg-text">{cmd.reason}</p>}
          {cmd.command && (
            <pre className="cmd" title={cmd.cwd ? `运行目录：${cmd.cwd}` : undefined}>
              <span className="p">$</span>
              {cmd.command}
            </pre>
          )}
          {cmd.rest && <p className="approval-why msg-text">{cmd.rest}</p>}
        </>
      )}
      {question && <p className="cv-req-quote msg-text">{r.body}</p>}
      {genericBody && <p className="approval-why msg-text">{r.body}</p>}
      {(r.kind === "dot_proposal" || r.kind === "info_approval" || r.kind === "spawn_approval" || r.kind === "workspace_request" || r.kind === "command_config_approval" || nativeShown) && (
        <div className="cv-req-body">
          {r.kind === "dot_proposal" && <ProposalDetails r={r} />}
          {r.kind === "info_approval" && <InfoApprovalDetails r={r} />}
          {r.kind === "spawn_approval" && <SpawnDetails r={r} />}
          {r.kind === "workspace_request" && <WorkspaceDetails r={r} />}
          {r.kind === "command_config_approval" && <CommandConfigDetails r={r} />}
          {nativeShown && <JsonFold value={r.nativeParams} summary={<>请求原文 {r.nativeMethod && <code>{r.nativeMethod}</code>}</>} />}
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
      {!question && (ui.canRespond || (r.kind === "dot_proposal" && pending)) && (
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
              ui.options.map((o) => (
                <Button
                  key={o.id}
                  variant={r.kind === "dot_proposal" ? "outline" : optionVariant(o, firstApprove)}
                  disabled={respond.isPending}
                  onClick={() => respond.mutate({ optionId: o.id, text: ui.allowText ? note : undefined })}
                >
                  {o.label}
                </Button>
              ))}
            {ui.canRespond && ui.allowText && !showNote && (
              <button type="button" className="link cv-req-addnote" onClick={() => setNoteOpen(true)}>
                {r.kind === "dot_proposal" ? "写不建的理由" : "附一句说明"}
              </button>
            )}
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
