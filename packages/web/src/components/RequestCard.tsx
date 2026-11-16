// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里的一条请求：按种类显示内容和回复方式（m1-spec 2.3、D-135、D-161）。
import { useState } from "react";
import type { AgentPreset, Request } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { useSettings } from "../api/queries.ts";
import { RUN_ON_LABEL, runOnOf, runOnText } from "../lib/checkRunOn.ts";
import { dotNameProblem } from "../lib/dotName.ts";
import { dataString, dotProposalOf, infoApprovalOf, requestData, responseUi } from "../lib/requests.ts";
import type { ResponseOption } from "../lib/requests.ts";
import { links } from "../lib/router.ts";
import {
  commandConfigKind,
  infoMode,
  label,
  networkMeaning,
  preset as presetLabel,
  presetMeaning,
  requestKind,
  requestStatus,
  responseCapability,
} from "../i18n/zh.ts";
import { AgentLink, DotLink, InfoTaskLink, ProjectName } from "./links.tsx";
import { ErrorBox, JsonFold, MetaLine, StatusBadge, Time } from "./ui.tsx";

const PRESETS: readonly string[] = ["read_only", "workspace_write", "full_access"];

function SpawnDetails({ r }: { r: Request }) {
  const d = requestData(r);
  const p = dataString(d, "preset");
  const network = d.network === true;
  const brief = dataString(d, "brief");
  return (
    <>
      <dl className="kv">
        {dataString(d, "title") && (
          <>
            <dt>任务</dt>
            <dd>{dataString(d, "title")}</dd>
          </>
        )}
        <dt>权限预设</dt>
        <dd>{p ? label(presetLabel, p) : "—"}</dd>
        <dt>联网</dt>
        <dd>{network ? "是" : "否"}</dd>
        {dataString(d, "workspaceId") && (
          <>
            <dt>工作区</dt>
            <dd><code>{dataString(d, "workspaceId")}</code></dd>
          </>
        )}
      </dl>
      {p === "full_access" && <div className="notice danger"><strong>完全访问：</strong>{presetMeaning.full_access}</div>}
      {p && p !== "full_access" && PRESETS.includes(p) && <div className="notice">{presetMeaning[p as AgentPreset]}</div>}
      {network && <div className="notice danger">{networkMeaning}</div>}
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
            <dd>
              {runOnText(runOn)}
              <ul className="small muted" style={{ margin: "4px 0 0", paddingLeft: 18 }}>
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
      {dataString(d, "commandLine") && <div className="terminal">{dataString(d, "commandLine")}</div>}
      <div className="notice">
        {kind === "init"
          ? "批准后，每次新建工作区时，平台会在沙箱里用这条命令初始化它（比如安装依赖）。"
          : "批准后，平台按上面的时机在沙箱里跑这条检查命令：交回汇报后跑的，结果附在汇报里交给 Dot；合并前跑的，通过了才合并。"}
      </div>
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
      {nameProblem && (
        <div className="notice danger">建议的名字不能直接用：{nameProblem}。按建议创建时请在表单里改一下。</div>
      )}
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
      {r.status === "pending" && (
        <div className="actions-row">
          <a className="button primary" href={links.newDot({ proposal: r.id })}>
            按建议创建
          </a>
          <span className="muted small">打开预填好的新建 Dot 表单，模型和密钥由你选</span>
        </div>
      )}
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
      <div className="small muted">问题全文（批准后，搜索词和抓取的网址都从这里来，会发给上面的来源）：</div>
      <pre className="ext-block">{a.question}</pre>
    </>
  );
}

function optionClass(o: ResponseOption): string {
  return o.tone === "approve" ? "primary" : o.tone === "reject" ? "danger" : "";
}

export function RequestCard({ request: r }: { request: Request }) {
  const ui = responseUi(r);
  const [text, setText] = useState("");
  const respond = useCommand((a: { optionId?: string; text?: string }) => commands.requestRespond(r.id, a), {
    invalidate: () => [qk.requests({ status: "pending" })],
  });
  const note = text.trim() ? text.trim() : undefined;
  const cap = r.responseCapability;
  return (
    <div className="card">
      <div className="card-head">
        <StatusBadge status={r.status} text={label(requestKind, r.kind)} title={label(requestStatus, r.status)} />
        <strong>{r.title}</strong>
        {r.isBlocking && <span className="tag">阻塞中</span>}
        <span className="spacer" />
        <MetaLine
          parts={[
            r.agentId && <AgentLink agentId={r.agentId} />,
            r.dotId && <DotLink dotId={r.dotId} />,
            <Time iso={r.createdAt} />,
          ]}
        />
      </div>
      <div className="card-body">
        {r.body && r.kind !== "info_approval" && r.kind !== "dot_proposal" && <div className="msg-text">{r.body}</div>}
        {r.kind === "dot_proposal" && <ProposalDetails r={r} />}
        {r.kind === "info_approval" && <InfoApprovalDetails r={r} />}
        {r.kind === "spawn_approval" && <SpawnDetails r={r} />}
        {r.kind === "workspace_request" && <WorkspaceDetails r={r} />}
        {r.kind === "command_config_approval" && <CommandConfigDetails r={r} />}
        {r.kind === "agent_approval" && r.nativeParams !== null && (
          <JsonFold value={r.nativeParams} summary={<>请求原文 {r.nativeMethod && <code>{r.nativeMethod}</code>}</>} />
        )}
        {(cap === "message" || cap === "not_resumable") && (
          <div className="muted small">
            {label(responseCapability, cap)}
            {cap === "not_resumable" && r.notResumableReason ? `：${r.notResumableReason}` : ""}
          </div>
        )}
        {ui.canRespond && (
          <>
            {ui.allowText && (
              <label className="field">
                <span>{ui.textLabel}</span>
                <textarea rows={ui.textOnly ? 3 : 2} value={text} onChange={(e) => setText(e.target.value)} />
              </label>
            )}
            <div className="actions-row">
              {ui.options.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  className={optionClass(o)}
                  disabled={respond.isPending}
                  onClick={() => respond.mutate({ optionId: o.id, text: ui.allowText ? note : undefined })}
                >
                  {o.label}
                </button>
              ))}
              {ui.allowText && (r.kind === "agent_question" || r.kind === "dot_question") && (
                <button
                  type="button"
                  className={ui.options.length ? "" : "primary"}
                  disabled={respond.isPending || !note}
                  onClick={() => respond.mutate({ text: note })}
                >
                  发送回答
                </button>
              )}
              {respond.isPending && <span className="muted small">正在提交…</span>}
            </div>
          </>
        )}
        <ErrorBox error={respond.error} />
      </div>
    </div>
  );
}
