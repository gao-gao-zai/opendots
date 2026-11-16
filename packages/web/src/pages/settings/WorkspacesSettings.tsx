// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 工作区：状态、磁盘占用，重新初始化和清理（m1-spec 2.3、6.1）。
// 里程碑 2 你可以直接新开 worktree（m2-spec 6.1、8.2）：不用批准，建好之后在"新建 Agent"里选它。
import { useState } from "react";
import type { Workspace } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useProjects, useWorkspaces } from "../../api/queries.ts";
import type { WorkspaceRow } from "../../api/queries.ts";
import { CheckField, SelectField } from "../../components/fields.tsx";
import { ConfirmButton, Empty, ErrorBox, Fold, Loading, StatusBadge, Time } from "../../components/ui.tsx";
import { formatBytes } from "../../lib/format.ts";
import { label, workspaceKind, workspaceStatus } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { NewWorktree } from "../agents/AgentForm.tsx";

/** 新开 worktree：先选项目。提交后列表里出现"正在创建"，初始化完成变 ready。 */
function CreateWorktree({ defaultProjectId }: { defaultProjectId: string }) {
  const projects = useProjects();
  const [projectId, setProjectId] = useState(defaultProjectId);
  const [created, setCreated] = useState<string | null>(null);
  const options = [{ value: "", label: "选一个项目" }, ...(projects.data?.items ?? []).map((p) => ({ value: p.id, label: p.name }))];
  return (
    <Fold summary="新开 worktree">
      <div className="form">
        <SelectField label="项目" value={projectId} options={options} onChange={setProjectId} />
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
  return (
    <>
      {w.status === "init_failed" && (
        <button type="button" className="small" disabled={reinit.isPending} onClick={() => reinit.mutate()}>
          重新初始化
        </button>
      )}{" "}
      {removable(w) && (
        <ConfirmButton className="small" confirmText="确认清理" disabled={remove.isPending} onConfirm={() => remove.mutate()}>
          清理
        </ConfirmButton>
      )}
      {(reinit.error || remove.error) && <ErrorBox error={reinit.error ?? remove.error} />}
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
    <div className="section">
      <CreateWorktree key={projectId} defaultProjectId={projectId} />
      <div className="actions-row" style={{ margin: "10px 0" }}>
        <select style={{ width: "auto" }} value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="按项目筛选">
          <option value="">全部项目</option>
          {projects.data?.items.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <CheckField label="显示已清理的" checked={showRemoved} onChange={setShowRemoved} />
        <span className="spacer" />
        <span className="muted small">合计 {formatBytes(total)}</span>
      </div>
      <ErrorBox error={workspaces.error} />
      {workspaces.isPending ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Empty>没有工作区</Empty>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th>项目</th>
              <th>种类</th>
              <th>目录 / 分支</th>
              <th>状态</th>
              <th>磁盘占用</th>
              <th>更新</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((w) => (
              <tr key={w.id}>
                <td>{projectName(w.projectId)}</td>
                <td>{label(workspaceKind, w.kind)}</td>
                <td>
                  <code>{w.path}</code>
                  {w.branch && (
                    <div className="muted small">
                      分支 <code>{w.branch}</code>
                      {w.baseRef && <> · 起点 <code>{w.baseRef}</code></>}
                    </div>
                  )}
                  {w.initFailReason && <div className="small" style={{ color: "var(--tone-bad)" }}>{w.initFailReason}</div>}
                </td>
                <td><StatusBadge status={w.status} text={label(workspaceStatus, w.status)} /></td>
                <td>{formatBytes(w.diskUsageBytes ?? null)}</td>
                <td><Time iso={w.updatedAt} /></td>
                <td className="actions"><WorkspaceActions w={w} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
