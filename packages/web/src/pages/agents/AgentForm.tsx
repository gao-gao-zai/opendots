// SPDX-License-Identifier: GPL-3.0-or-later
// 你直接新建 Agent（m2-spec 6.1）：选项目和工作区，或者先新开 worktree；预设写明实际含义；模型从 Codex 的模型列表里选。
// 你自己建的不要派活批准：提交表单就是批准（D-135 第 3 点防的是 Dot 被注入）。也没有权限上限：你就是最高一层（D-45）。
import { useState } from "react";
import type { AgentPreset } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useProjects, useSystem, useWorkspaces } from "../../api/queries.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { CheckField, SelectField, TextArea, TextField } from "../../components/fields.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { label, networkMeaning, preset as presetLabel, presetMeaning, workspaceKind, workspaceStatus } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import {
  EMPTY_AGENT_FORM,
  REASONING_EFFORTS,
  agentCreateBody,
  agentFormProblems,
  resultId,
  selectableWorkspaces,
  workspaceCreateBody,
} from "./agentForm.ts";
import type { AgentFormState } from "./agentForm.ts";

const PRESETS: readonly AgentPreset[] = ["read_only", "workspace_write", "full_access"];

/** 先新开一个 worktree（workspace.create，不用批准）；建好之前 Agent 不能提交。 */
export function NewWorktree({ projectId, onCreated }: { projectId: string; onCreated: (workspaceId: string | null) => void }) {
  const [baseRef, setBaseRef] = useState("");
  const [shortName, setShortName] = useState("");
  const create = useCommand(() => commands.workspaceCreate(workspaceCreateBody({ projectId, baseRef, shortName })), {
    invalidate: () => [qk.workspaces({ projectId })],
    onSuccess: (res) => onCreated(resultId(res.result, "workspaceId")),
  });
  return (
    <fieldset>
      <legend>新开 worktree</legend>
      <div className="form-row">
        <TextField label="起点（分支或提交）" hint="不填用项目的默认分支" value={baseRef} onChange={setBaseRef} placeholder="main" />
        <TextField label="简短名" hint="用在分支名和目录名里，不填自动起" value={shortName} onChange={setShortName} placeholder="fix-login" />
      </div>
      <div className="actions-row">
        <Button disabled={!projectId || create.isPending} onClick={() => create.mutate()}>
          {create.isPending ? "正在提交…" : "新开 worktree"}
        </Button>
        <span className="muted small">建好、初始化完成（ready）之后才能在里面新建 Agent</span>
      </div>
      <ErrorBox error={create.error} />
    </fieldset>
  );
}

export function AgentForm() {
  const [f, setF] = useState<AgentFormState>(EMPTY_AGENT_FORM);
  const set = <K extends keyof AgentFormState>(k: K, v: AgentFormState[K]) => setF((x) => ({ ...x, [k]: v }));
  const projects = useProjects();
  const workspaces = useWorkspaces(f.projectId ? { projectId: f.projectId } : {});
  const system = useSystem();
  const all = workspaces.data?.items ?? [];
  const usable = f.projectId ? selectableWorkspaces(all, f.projectId) : [];
  const chosen = all.find((w) => w.id === f.workspaceId);
  const problems = agentFormProblems(f, all);
  const models = system.data?.codex.models ?? [];
  const create = useCommand(() => commands.agentCreate(agentCreateBody(f, f.workspaceId)), {
    invalidate: () => [qk.agents({})],
    onSuccess: (res) => {
      const id = resultId(res.result, "agentId");
      navigate(id ? links.agent(id) : links.agents({ owner: "none" }));
    },
  });

  return (
    <form
      className="form ag-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (problems.length === 0) create.mutate();
      }}
    >
      <div className="notice info">
        你直接建的 Agent 不用再批准：提交表单就是批准。它不归任何 Dot，汇报、出错、停止都以通知告诉你；
        之后可以在 Agent 详情页"交给 Dot 接管"。
      </div>

      <fieldset>
        <legend>在哪里干活</legend>
        <SelectField
          label="项目"
          value={f.projectId}
          onChange={(v) => setF((x) => ({ ...x, projectId: v, workspaceId: "" }))}
          options={[{ value: "", label: "选一个项目" }, ...(projects.data?.items ?? []).map((p) => ({ value: p.id, label: p.name }))]}
        />
        {f.projectId && (
          <div className="choice" role="radiogroup" aria-label="工作区">
            <label>
              <input type="radio" checked={f.workspaceMode === "existing"} onChange={() => set("workspaceMode", "existing")} />
              用已有的工作区
            </label>
            <label>
              <input type="radio" checked={f.workspaceMode === "new"} onChange={() => set("workspaceMode", "new")} />
              新开 worktree
            </label>
          </div>
        )}
        {f.projectId && f.workspaceMode === "existing" && (
          <>
            <SelectField
              label="工作区"
              hint="项目目录本身或者已有的 worktree，只列出 ready 的"
              value={f.workspaceId}
              onChange={(v) => set("workspaceId", v)}
              options={[
                { value: "", label: usable.length ? "选一个工作区" : "这个项目还没有 ready 的工作区" },
                ...usable.map((w) => ({ value: w.id, label: `${label(workspaceKind, w.kind)} · ${w.branch ?? w.path}` })),
                // 刚新开、还没 ready 的 worktree 也放进来，免得选中的值不在列表里。
                ...(f.workspaceId && !usable.some((w) => w.id === f.workspaceId)
                  ? [{ value: f.workspaceId, label: `新开的 worktree（${chosen ? label(workspaceStatus, chosen.status) : "正在创建"}）` }]
                  : []),
              ]}
            />
            {chosen && chosen.status !== "ready" && (
              <div className="ag-form-note">
                <StatusDot status={chosen.status} label={label(workspaceStatus, chosen.status)} /> 新开的 worktree 还在准备，好了再提交
              </div>
            )}
          </>
        )}
        {f.projectId && f.workspaceMode === "new" && (
          <NewWorktree
            projectId={f.projectId}
            onCreated={(id) => setF((x) => ({ ...x, workspaceMode: "existing", workspaceId: id ?? "" }))}
          />
        )}
        {f.workspaceMode === "existing" && f.workspaceId && !chosen && (
          <div className="ag-form-note">新开的 worktree 正在创建，ready 之后就能提交</div>
        )}
        {chosen?.status === "init_failed" && (
          <div className="notice danger">初始化失败：{chosen.initFailReason ?? "原因不明"}。可以在设置的工作区里重新初始化。</div>
        )}
      </fieldset>

      <TextField label="标题" value={f.title} onChange={(v) => set("title", v)} required />
      <TextArea label="任务简报" hint="Agent 开工时看到的就是这段话" rows={6} value={f.brief} onChange={(v) => set("brief", v)} />

      <fieldset>
        <legend>权限</legend>
        <SelectField
          label="权限预设"
          value={f.preset}
          onChange={(v) => set("preset", v)}
          options={PRESETS.map((p) => ({ value: p, label: presetLabel[p] }))}
        />
        <div className={`notice ${f.preset === "full_access" ? "danger" : "info"}`}>
          {f.preset === "full_access" && <strong>完全访问：</strong>}
          {presetMeaning[f.preset]}
        </div>
        <CheckField label="允许联网" checked={f.network} onChange={(v) => set("network", v)} />
        {f.network && <div className="notice danger">{networkMeaning}</div>}
        <CheckField
          label="允许和其他可写的 Agent 共用这个工作区"
          hint="默认一个工作区同时只有一个可写的 Agent"
          checked={f.allowSharedWrite}
          onChange={(v) => set("allowSharedWrite", v)}
        />
        <TextArea
          label="改动范围（可选）"
          hint="一行一个路径或 glob；交回汇报时平台检查有没有改到范围外的文件"
          rows={2}
          mono
          value={f.changeScope}
          onChange={(v) => set("changeScope", v)}
        />
      </fieldset>

      <fieldset>
        <legend>模型</legend>
        <div className="form-row">
          <SelectField
            label="模型"
            hint={models.length ? "来自 Codex 的模型列表" : "没取到 Codex 的模型列表，用默认模型"}
            value={f.model}
            onChange={(v) => set("model", v)}
            options={[{ value: "", label: "Codex 的默认模型" }, ...models.map((m) => ({ value: m, label: m }))]}
          />
          <SelectField
            label="推理强度"
            value={f.reasoningEffort}
            onChange={(v) => set("reasoningEffort", v)}
            options={[{ value: "", label: "默认" }, ...REASONING_EFFORTS.map((e) => ({ value: e, label: e }))]}
          />
        </div>
      </fieldset>

      {problems.length > 0 && (
        <ul className="ag-form-problems">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <div className="actions-row">
        <Button type="submit" variant="primary" disabled={problems.length > 0 || create.isPending}>
          {create.isPending ? "正在提交…" : "新建 Agent"}
        </Button>
        <ButtonLink href={links.agents()}>取消</ButtonLink>
      </div>
      <ErrorBox error={create.error} />
    </form>
  );
}
