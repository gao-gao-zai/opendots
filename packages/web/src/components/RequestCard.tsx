// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里的一条请求：按种类显示内容和回复方式（m1-spec 2.3、D-135、D-161）。
import { useState } from "react";
import type { AgentPreset, Request } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { RUN_ON_LABEL, runOnOf, runOnText } from "../lib/checkRunOn.ts";
import { dataString, requestData, responseUi } from "../lib/requests.ts";
import type { ResponseOption } from "../lib/requests.ts";
import {
  commandConfigKind,
  label,
  networkMeaning,
  preset as presetLabel,
  presetMeaning,
  requestKind,
  requestStatus,
  responseCapability,
} from "../i18n/zh.ts";
import { AgentLink, DotLink, ProjectName } from "./links.tsx";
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
        {r.body && <div className="msg-text">{r.body}</div>}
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
