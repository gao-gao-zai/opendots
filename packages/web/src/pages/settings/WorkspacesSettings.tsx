// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 工作区：状态、磁盘占用，重新初始化和清理（m1-spec 2.3、6.1）。
// 里程碑 2 你可以直接新开 worktree（m2-spec 6.1、8.2）：不用批准，建好之后在"新建 Agent"里选它。
// 每个工作区按谁在用它来叫（任务单 #12、Agent「…」，见 workspaceNames.ts），分支只写短名；
// 完整的路径和分支名在悬停提示里，也能从“…”菜单复制。时间写成“今天 09:57”。
import { useEffect, useState } from "react";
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
import { Empty, ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { formatBytes } from "../../lib/format.ts";
import { label, t, workspaceKind, workspaceStatus } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { NewWorktree } from "../agents/AgentForm.tsx";
import { When } from "../dots/When.tsx";
import { agentsText, branchSuffix, useWorkspaceOwners } from "./workspaceNames.ts";
import type { WorkspaceOwner } from "./workspaceNames.ts";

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
          {projectId && <NewWorktree key={projectId} projectId={projectId} onCreated={(id) => setCreated(id ?? "")} />}
        </FormRows>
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

/** 写剪贴板；不是安全上下文（局域网 http）时退回 execCommand。 */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function WorkspaceActions({ w, name }: { w: Workspace; name: string }) {
  const inv = () => [qk.workspaces({})];
  const reinit = useCommand(() => commands.workspaceReinit(w.id), { invalidate: inv });
  const remove = useCommand(() => commands.workspaceRemove(w.id), { invalidate: inv });
  const [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = (text: string, done: string) => {
    void copyText(text).then((ok) => setCopied(ok ? done : t.settings.copyFailed));
  };
  return (
    <>
      <div className="set-row-actions">
        {copied && (
          <span className="set-copied" role="status">
            {copied}
          </span>
        )}
        {w.status === "init_failed" && (
          <Button size="sm" disabled={reinit.isPending} onClick={() => reinit.mutate()}>
            重新初始化
          </Button>
        )}
        <Menu
          size="sm"
          label={`${t.settings.more}：${name}`}
          items={[
            { label: t.settings.copyPath, icon: "folder", onSelect: () => copy(w.path, t.settings.copiedPath) },
            !!w.branch && { label: t.settings.copyBranch, icon: "file", onSelect: () => copy(w.branch ?? "", t.settings.copiedBranch) },
            removable(w) && "separator",
            removable(w) && { label: "清理", icon: "trash", danger: true, disabled: remove.isPending, onSelect: () => setConfirm(true) },
          ]}
        />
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
        <p>{name}</p>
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

/** 在里面干活的 Agent：“Agent「实现记住我」”（好几个时“等 3 个”），点了去最近动过的那个。 */
function AgentsLink({ owner, className }: { owner: WorkspaceOwner; className?: string }) {
  const first = owner.agents[0];
  if (!first) return null;
  return (
    <a className={`set-plain-link${className ? ` ${className}` : ""}`} href={links.agent(first.id)}>
      {agentsText(owner.agents)}
    </a>
  );
}

/** 一个工作区的名字：任务单和在里面干活的 Agent；都没有时写项目名和种类。链接点了去任务单、Agent 页。 */
function WorkspaceTitle({ owner, fallback }: { owner: WorkspaceOwner; fallback: string }) {
  if (!owner.workOrder && !owner.agents.length) return <>{fallback}</>;
  return (
    <>
      {owner.workOrder && (
        <a className="set-plain-link" href={links.workOrder(owner.workOrder.id)}>
          {owner.workOrder.label}
        </a>
      )}
      {owner.workOrder && owner.agents.length > 0 && <span className="set-sep">·</span>}
      <AgentsLink owner={owner} className="set-sub-inline" />
    </>
  );
}

const NO_OWNER: WorkspaceOwner = { workOrder: null, agents: [] };

/** 给“…”菜单、确认框念的名字（纯文字）。 */
function plainName(owner: WorkspaceOwner, fallback: string): string {
  return [owner.workOrder?.label, agentsText(owner.agents)].filter(Boolean).join(" · ") || fallback;
}

export function WorkspacesSettings() {
  const [projectId, setProjectId] = useState("");
  const [showRemoved, setShowRemoved] = useState(false);
  const projects = useProjects();
  const workspaces = useWorkspaces(projectId ? { projectId } : {});
  const ownerOf = useWorkspaceOwners();
  const projectName = (id: string) => projects.data?.items.find((p) => p.id === id)?.name ?? "";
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
            {rows.map((w) => {
              const owner = ownerOf(w);
              const kind = label(workspaceKind, w.kind);
              const where = [projectName(w.projectId), kind].filter(Boolean).join(" · ");
              // 项目根目录、现有目录按目录叫（路径是你自己的目录，照写），在里面干活的 Agent 写在下面；
              // 平台建的 worktree 按它的任务单和 Agent 叫，路径只在悬停提示和“…”菜单里
              const dir = w.kind === "project_root" || w.kind === "existing_dir";
              const named = dir ? NO_OWNER : owner;
              const hasName = !!named.workOrder || named.agents.length > 0;
              const branch = branchSuffix(w);
              return (
                <div className="set-row set-item" key={w.id}>
                  <div className="lab" title={[w.path, w.branch ? `${t.settings.wsBranch} ${w.branch}` : null].filter(Boolean).join("\n")}>
                    <div className="h">
                      <WorkspaceTitle owner={named} fallback={where} />
                    </div>
                    {dir && owner.agents.length > 0 && (
                      <div className="d">
                        <AgentsLink owner={owner} />
                      </div>
                    )}
                    {dir ? (
                      <div className="d mono">{w.path}</div>
                    ) : (
                      <div className="d">
                        {hasName && (
                          <>
                            {where}
                            {(branch || w.baseRef) && <span className="set-sep">·</span>}
                          </>
                        )}
                        {branch && (
                          <span className="set-nowrap">
                            {t.settings.wsBranch} <code>{branch}</code>
                          </span>
                        )}
                        {branch && w.baseRef && <span className="set-sep">·</span>}
                        {w.baseRef && (
                          <span className="set-nowrap">
                            {t.settings.wsBase} <code>{w.baseRef}</code>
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
                      <When iso={w.updatedAt} />
                    </span>
                  </div>
                  <WorkspaceActions w={w} name={plainName(named, where)} />
                </div>
              );
            })}
          </FormRows>
        )}
      </Section>
    </>
  );
}
