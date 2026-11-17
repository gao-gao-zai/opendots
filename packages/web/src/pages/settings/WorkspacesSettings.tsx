// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 工作区：状态、磁盘占用，重新初始化和清理（m1-spec 2.3、6.1）。
// 里程碑 2 你可以直接新开 worktree（m2-spec 6.1、8.2）：不用批准，建好之后在"新建 Agent"里选它。
import { useState } from "react";
import type { Workspace } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useProjects, useWorkspaces } from "../../api/queries.ts";
import type { WorkspaceRow } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, SelectRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { Menu } from "../../components/Menu.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { Empty, ErrorBox, Fold, Loading, Time } from "../../components/ui.tsx";
import { formatBytes } from "../../lib/format.ts";
import { label, t, workspaceKind, workspaceStatus } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { NewWorktree } from "../agents/AgentForm.tsx";

/** 新开 worktree：先选项目。提交后列表里出现"正在创建"，初始化完成变 ready。 */
function CreateWorktree({ defaultProjectId }: { defaultProjectId: string }) {
  const projects = useProjects();
  const [projectId, setProjectId] = useState(defaultProjectId);
  const [created, setCreated] = useState<string | null>(null);
  const options = [{ value: "", label: "选一个项目" }, ...(projects.data?.items ?? []).map((p) => ({ value: p.id, label: p.name }))];
  return (
    <Fold summary="新开 worktree" className="set-fold">
      <div className="set-stack">
        <FormRows>
          <SelectRow label="项目" value={projectId} options={options} onChange={setProjectId} />
        </FormRows>
        {projectId && <NewWorktree key={projectId} projectId={projectId} onCreated={(id) => setCreated(id ?? "")} />}
        {created !== null && (
          <div className="notice">
            已经提交，正在创建。好了之后可以 <a href={links.newAgent()}>新建 Agent</a> 并选它。
          </div>
        )}
      </div>
    </Fold>
  );
}

/** 只有平台建的 worktree 能清理；项目根目录和你批准的现有目录不删。 */
function removable(w: Workspace): boolean {
  return (w.kind === "worktree" || w.kind === "merge_temp") && (w.status === "ready" || w.status === "init_failed");
}

function WorkspaceActions({ w }: { w: Workspace }) {
  const inv = () => [qk.workspaces({})];
  const reinit = useCommand(() => commands.workspaceReinit(w.id), { invalidate: inv });
  const remove = useCommand(() => commands.workspaceRemove(w.id), { invalidate: inv });
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <div className="set-row-actions">
        {w.status === "init_failed" && (
          <Button size="sm" disabled={reinit.isPending} onClick={() => reinit.mutate()}>
            重新初始化
          </Button>
        )}
        {removable(w) ? (
          <Menu
            size="sm"
            label={`${t.settings.more}：${w.path}`}
            items={[{ label: "清理", icon: "trash", danger: true, disabled: remove.isPending, onSelect: () => setConfirm(true) }]}
          />
        ) : (
          <span className="set-menu-slot" />
        )}
      </div>
      <ConfirmDialog
        open={confirm}
        title={t.settings.cleanWorkspaceTitle}
        confirmLabel="清理"
        pending={remove.isPending}
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          remove.mutate();
          setConfirm(false);
        }}
      >
        <p className="mono small">{w.path}</p>
        <p>{t.settings.cleanWorkspaceBody}</p>
      </ConfirmDialog>
      {(reinit.error || remove.error) && (
        <div className="set-row-err">
          <ErrorBox error={reinit.error ?? remove.error} />
        </div>
      )}
    </>
  );
}

export function WorkspacesSettings() {
  const [projectId, setProjectId] = useState("");
  const [showRemoved, setShowRemoved] = useState(false);
  const projects = useProjects();
  const workspaces = useWorkspaces(projectId ? { projectId } : {});
  const projectName = (id: string) => projects.data?.items.find((p) => p.id === id)?.name ?? id;
  const rows: WorkspaceRow[] = [...(workspaces.data?.items ?? [])]
    .filter((w) => showRemoved || w.status !== "removed")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const total = rows.reduce((s, w) => s + (w.diskUsageBytes ?? 0), 0);
  return (
    <>
      <Section title="工作区" count={workspaces.isPending ? null : rows.length}>
        <CreateWorktree key={projectId} defaultProjectId={projectId} />
        <div className="toolbar set-toolbar">
          <select className="filter" value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="按项目筛选">
            <option value="">全部项目</option>
            {projects.data?.items.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <label className="check set-check-inline">
            <input type="checkbox" checked={showRemoved} onChange={(e) => setShowRemoved(e.target.checked)} />
            <span>显示已清理的</span>
          </label>
          <span className="push muted small">合计 {formatBytes(total)}</span>
        </div>
        <ErrorBox error={workspaces.error} />
        {workspaces.isPending ? (
          <Loading />
        ) : rows.length === 0 ? (
          <FormRows>
            <Empty>没有工作区</Empty>
          </FormRows>
        ) : (
          <FormRows>
            {rows.map((w) => (
              <div className="set-row set-item" key={w.id}>
                <div className="lab">
                  <div className="h">
                    {projectName(w.projectId)}
                    <span className="set-sep">·</span>
                    <span className="set-sub-inline">{label(workspaceKind, w.kind)}</span>
                  </div>
                  <div className="d mono" title={w.path}>
                    {w.path}
                  </div>
                  {w.branch && (
                    <div className="d">
                      分支 <code>{w.branch}</code>
                      {w.baseRef && (
                        <span className="set-nowrap">
                          <span className="set-sep">·</span>起点 <code>{w.baseRef}</code>
                        </span>
                      )}
                    </div>
                  )}
                  {w.initFailReason && <div className="d set-err-text">{w.initFailReason}</div>}
                </div>
                <div className="set-row-meta set-meta-stack">
                  <StatusDot status={w.status} label={label(workspaceStatus, w.status)} />
                  <span className="set-time">
                    {typeof w.diskUsageBytes === "number" && (
                      <>
                        <span title="占用的磁盘">{formatBytes(w.diskUsageBytes)}</span>
                        <span className="set-sep">·</span>
                      </>
                    )}
                    <Time iso={w.updatedAt} />
                  </span>
                </div>
                <WorkspaceActions w={w} />
              </div>
            ))}
          </FormRows>
        )}
      </Section>
    </>
  );
}
