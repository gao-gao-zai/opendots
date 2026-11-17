// SPDX-License-Identifier: GPL-3.0-or-later
// 你直接新建 Agent（m2-spec 6.1）：选项目和工作区，或者先新开 worktree；预设写明实际含义；模型从 Codex 的模型列表里选。
// 你自己建的不要派活批准：提交表单就是批准（D-135 第 3 点防的是 Dot 被注入）。也没有权限上限：你就是最高一层（D-45）。
// 样子和新建 Dot 一样（设置页那种成组的行，960 栏）：分几块，名字和说明在左、控件在右；权限预设是一列单选行；
// 点了提交才把没填好的标在字段下面；底部是主按钮和取消（pages/settings/SettingFields.tsx 的 useSubmitAttempt、CreateFooter）。
import { useId, useState } from "react";
import type { ReactNode } from "react";
import type { AgentPreset } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useProjects, useSystem, useWorkspaces } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { Segmented } from "../../components/Controls.tsx";
import { FieldRow, FormRows, PickRow, SelectRow, SwitchRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { label, networkMeaning, preset as presetLabel, presetMeaning, workspaceStatus } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import { CreateFooter, useSubmitAttempt } from "../settings/SettingFields.tsx";
import { useWorkspaceOwners, workspaceOptionLabel } from "../settings/workspaceNames.ts";
import {
  EMPTY_AGENT_FORM,
  REASONING_EFFORTS,
  agentCreateBody,
  agentFormIssues,
  resultId,
  selectableWorkspaces,
  workspaceCreateBody,
} from "./agentForm.ts";
import type { AgentFormState } from "./agentForm.ts";

const PRESETS: readonly AgentPreset[] = ["read_only", "workspace_write", "full_access"];

/**
 * 先新开一个 worktree（workspace.create，不用批准）；建好之前 Agent 不能提交。
 * 画成几行（起点、简短名、按钮），放在调用方的 FormRows 里。error 是表单标在这里的没填好的说明。
 */
export function NewWorktree({
  projectId,
  onCreated,
  error,
}: {
  projectId: string;
  onCreated: (workspaceId: string | null) => void;
  error?: string;
}) {
  const [baseRef, setBaseRef] = useState("");
  const [shortName, setShortName] = useState("");
  const errorId = useId();
  const create = useCommand(() => commands.workspaceCreate(workspaceCreateBody({ projectId, baseRef, shortName })), {
    invalidate: () => [qk.workspaces({ projectId })],
    onSuccess: (res) => onCreated(resultId(res.result, "workspaceId")),
  });
  return (
    <>
      <TextRow label="起点（分支或提交）" hint="不填用项目的默认分支" mono value={baseRef} onChange={setBaseRef} placeholder="main" />
      <TextRow label="简短名" hint="用在分支名和目录名里，不填自动起" mono value={shortName} onChange={setShortName} placeholder="fix-login" />
      <FieldRow label="建好之后才能用" hint="要等创建和初始化完成（ready），才能在里面新建 Agent" error={error} errorId={errorId}>
        <Button
          disabled={!projectId || create.isPending}
          onClick={() => create.mutate()}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
        >
          {create.isPending ? "正在提交…" : "新开 worktree"}
        </Button>
        {!!create.error && (
          <div className="set-row-err">
            <ErrorBox error={create.error} />
          </div>
        )}
      </FieldRow>
    </>
  );
}

export function AgentForm() {
  const [f, setF] = useState<AgentFormState>(EMPTY_AGENT_FORM);
  const set = <K extends keyof AgentFormState>(k: K, v: AgentFormState[K]) => setF((x) => ({ ...x, [k]: v }));
  const projects = useProjects();
  const workspaces = useWorkspaces(f.projectId ? { projectId: f.projectId } : {});
  const system = useSystem();
  const ownerOf = useWorkspaceOwners();
  const all = workspaces.data?.items ?? [];
  const usable = f.projectId ? selectableWorkspaces(all, f.projectId) : [];
  const chosen = all.find((w) => w.id === f.workspaceId);
  const issues = agentFormIssues(f, all);
  const attempt = useSubmitAttempt(issues);
  const models = system.data?.codex.models ?? [];
  const create = useCommand(() => commands.agentCreate(agentCreateBody(f, f.workspaceId)), {
    invalidate: () => [qk.agents({})],
    onSuccess: (res) => {
      const id = resultId(res.result, "agentId");
      navigate(id ? links.agent(id) : links.agents({ owner: "none" }));
    },
  });

  // 工作区下拉框的说明：选中的还没好时写它的状态
  let workspaceHint: ReactNode = "项目目录本身或者已有的 worktree，只列出就绪的";
  if (f.workspaceId && !chosen) workspaceHint = "新开的 worktree 正在创建，就绪之后就能提交";
  else if (chosen && chosen.status !== "ready") {
    workspaceHint = (
      <span className="set-inline">
        <StatusDot status={chosen.status} label={label(workspaceStatus, chosen.status)} />
        新开的 worktree 还在准备，好了再提交
      </span>
    );
  }

  return (
    <form
      className="form set-form agent-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (attempt.check(e.currentTarget) && !create.isPending) create.mutate();
      }}
    >
      <div className="notice info">
        你直接建的 Agent 不用再批准：提交表单就是批准。它不归任何 Dot，汇报、出错、停止都以通知告诉你；
        之后可以在 Agent 详情页"交给 Dot 接管"。
      </div>

      <Section title="在哪里干活">
        <FormRows>
          <SelectRow
            label="项目"
            value={f.projectId}
            onChange={(v) => setF((x) => ({ ...x, projectId: v, workspaceId: "" }))}
            options={[{ value: "", label: "选一个项目" }, ...(projects.data?.items ?? []).map((p) => ({ value: p.id, label: p.name }))]}
            error={attempt.errorOf("projectId")}
          />
          <FieldRow label="工作区" hint={f.projectId ? "用已有的，或者先新开一个 worktree" : "先选项目"}>
            <Segmented<AgentFormState["workspaceMode"]>
              label="工作区"
              value={f.workspaceMode}
              onChange={(v) => set("workspaceMode", v)}
              options={[
                { value: "existing", label: "用已有的工作区", disabled: !f.projectId },
                { value: "new", label: "新开 worktree", disabled: !f.projectId },
              ]}
            />
          </FieldRow>
          {f.projectId && f.workspaceMode === "existing" && (
            <SelectRow
              label="选一个工作区"
              hint={workspaceHint}
              value={f.workspaceId}
              onChange={(v) => set("workspaceId", v)}
              error={attempt.errorOf("workspaceId")}
              options={[
                { value: "", label: usable.length ? "选一个工作区" : "这个项目还没有就绪的工作区" },
                ...usable.map((w) => ({ value: w.id, label: workspaceOptionLabel(w, ownerOf(w)) })),
                // 刚新开、还没 ready 的 worktree 也放进来，免得选中的值不在列表里。
                ...(f.workspaceId && !usable.some((w) => w.id === f.workspaceId)
                  ? [{ value: f.workspaceId, label: `新开的 worktree（${chosen ? label(workspaceStatus, chosen.status) : "正在创建"}）` }]
                  : []),
              ]}
            />
          )}
          {f.projectId && f.workspaceMode === "new" && (
            <NewWorktree
              projectId={f.projectId}
              error={attempt.errorOf("workspaceId")}
              onCreated={(id) => setF((x) => ({ ...x, workspaceMode: "existing", workspaceId: id ?? "" }))}
            />
          )}
          {chosen?.status === "init_failed" && (
            <div className="set-row set-row-note">
              <div className="notice danger">初始化失败：{chosen.initFailReason ?? "原因不明"}。可以在设置的工作区里重新初始化。</div>
            </div>
          )}
        </FormRows>
      </Section>

      <Section title="任务">
        <FormRows>
          <TextRow label="标题" wide value={f.title} onChange={(v) => set("title", v)} required error={attempt.errorOf("title")} />
          <TextAreaRow
            label="任务简报"
            hint="Agent 开工时看到的就是这段话"
            rows={6}
            value={f.brief}
            onChange={(v) => set("brief", v)}
            error={attempt.errorOf("brief")}
          />
        </FormRows>
      </Section>

      <Section title="权限">
        <div className="set-stack">
          <FormRows>
            <div role="radiogroup" aria-label="权限预设" className="set-radios">
              {PRESETS.map((p) => (
                <PickRow
                  key={p}
                  type="radio"
                  name="preset"
                  label={presetLabel[p]}
                  hint={presetMeaning[p]}
                  checked={f.preset === p}
                  className={p === "full_access" && f.preset === p ? "set-pick-danger" : undefined}
                  onChange={() => set("preset", p)}
                />
              ))}
            </div>
          </FormRows>
          <FormRows>
            <SwitchRow label="允许联网" hint="默认不联网" checked={f.network} onChange={(v) => set("network", v)} />
            {f.network && (
              <div className="set-row set-row-note">
                <div className="notice danger">{networkMeaning}</div>
              </div>
            )}
            <SwitchRow
              label="允许和其他可写的 Agent 共用这个工作区"
              hint="默认一个工作区同时只有一个可写的 Agent"
              checked={f.allowSharedWrite}
              onChange={(v) => set("allowSharedWrite", v)}
            />
            <TextAreaRow
              label="改动范围（可选）"
              hint="一行一个路径或 glob；交回汇报时平台检查有没有改到范围外的文件"
              rows={2}
              mono
              value={f.changeScope}
              onChange={(v) => set("changeScope", v)}
            />
          </FormRows>
        </div>
      </Section>

      <Section title="模型">
        <FormRows>
          <SelectRow
            label="模型"
            hint={models.length ? "来自 Codex 的模型列表" : "没取到 Codex 的模型列表，用默认模型"}
            value={f.model}
            onChange={(v) => set("model", v)}
            options={[{ value: "", label: "Codex 的默认模型" }, ...models.map((m) => ({ value: m, label: m }))]}
          />
          <SelectRow
            label="推理强度"
            value={f.reasoningEffort}
            onChange={(v) => set("reasoningEffort", v)}
            options={[{ value: "", label: "默认" }, ...REASONING_EFFORTS.map((e) => ({ value: e, label: e }))]}
          />
        </FormRows>
      </Section>

      <CreateFooter
        submitLabel="新建 Agent"
        pendingLabel="正在提交…"
        pending={create.isPending}
        cancelHref={links.agents()}
        note={attempt.note}
        error={create.error}
      />
    </form>
  );
}
