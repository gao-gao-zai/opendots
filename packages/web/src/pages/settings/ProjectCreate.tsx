// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 项目 → 登记项目（m7-spec 2.4、第 10 节、13.2）：三种来源。
// 本机：照旧填本机的根目录。服务器上已有的目录：选一台连着的服务器，填服务器上的绝对路径（server 经助手 realpath、
// 确认是 git 仓库）。在服务器上 clone：填地址、目标目录、分支，发 project.clone，下面每秒拉一次进度
// （GET /machines/:id/clones），成功后链到登记上的项目；失败写原因，不自动重试。
import { useEffect, useState } from "react";
import type { Project } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { CLONE_WAIT_MS, useMachineClones, useMachines } from "../../api/machines.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { Segmented } from "../../components/Controls.tsx";
import { FieldRow, FormRows, SelectRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { t } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import {
  EMPTY_PROJECT_FORM,
  PROJECT_SOURCES,
  cloneEffectId,
  cloneNameFallback,
  clonePercent,
  cloneStatusText,
  clonedProject,
  machineOptions,
  projectCloneBody,
  projectCreateBody,
  projectFormIssues,
  projectFormReady,
  projectFormText as pt,
} from "./projectForm.ts";
import type { ProjectCreateForm, ProjectSource } from "./projectForm.ts";

export function createdProjectId(result: unknown): string | null {
  const r = result as { projectId?: unknown; id?: unknown } | null | undefined;
  if (r && typeof r.projectId === "string") return r.projectId;
  if (r && typeof r.id === "string") return r.id;
  return null;
}

/** 发出去的一次 clone：哪台服务器、动作编号（老的后台不返回时按目标目录找）。 */
export interface CloneTicket {
  machineId: string;
  effectId: string | null;
  targetPath: string;
}

export function ProjectCreate({ projects }: { projects: readonly Project[] }) {
  const machines = useMachines();
  const machineList = machines.data?.items ?? [];
  const [f, setF] = useState<ProjectCreateForm>(EMPTY_PROJECT_FORM);
  const [ticket, setTicket] = useState<CloneTicket | null>(null);
  const set =
    <K extends keyof ProjectCreateForm>(k: K) =>
    (v: ProjectCreateForm[K]) =>
      setF((s) => ({ ...s, [k]: v }));
  const issues = projectFormIssues(f, machineList);
  const ready = projectFormReady(f, machineList);
  const create = useCommand(() => commands.projectCreate(projectCreateBody(f)), {
    invalidate: () => [qk.projects()],
    onSuccess: (res) => navigate(links.settings("projects", createdProjectId(res.result))),
  });
  const clone = useCommand(() => commands.projectClone(f.machineId, projectCloneBody(f)), {
    invalidate: () => [qk.machineClones(f.machineId)],
    onSuccess: (res) => setTicket({ machineId: f.machineId, effectId: cloneEffectId(res.result), targetPath: f.targetPath.trim() }),
  });
  const pending = create.isPending || clone.isPending;
  const remote = f.source !== "local";
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || pending) return;
        if (f.source === "clone") clone.mutate();
        else create.mutate();
      }}
    >
      <Section title="登记项目">
        <div className="set-stack">
          <FormRows>
            <FieldRow label={pt.source} hint={pt.sourceHint}>
              <Segmented<ProjectSource> label={pt.source} value={f.source} onChange={set("source")} options={PROJECT_SOURCES} />
            </FieldRow>
            {remote && (
              <SelectRow
                label={pt.machine}
                hint={machineList.length || machines.isPending ? pt.machineHint : <a href={links.settings("machines")}>{pt.noMachines}</a>}
                value={f.machineId}
                options={machineOptions(machineList)}
                error={f.machineId ? (issues.machineId ?? undefined) : undefined}
                onChange={set("machineId")}
              />
            )}
            {f.source === "clone" ? (
              <>
                <TextRow label={pt.url} hint={pt.urlHint} mono wide value={f.url} onChange={set("url")} placeholder="https://github.com/me/app.git" error={issues.url ?? undefined} />
                <TextRow
                  label={pt.target}
                  hint={pt.targetHint}
                  mono
                  wide
                  value={f.targetPath}
                  onChange={set("targetPath")}
                  placeholder="/home/me/code/app"
                  error={issues.targetPath ?? undefined}
                />
                <TextRow label={pt.branch} hint={pt.branchHint} mono value={f.branch} onChange={set("branch")} error={issues.branch ?? undefined} />
                <TextRow label="名字" hint={pt.nameHint(cloneNameFallback(f.targetPath))} value={f.name} onChange={set("name")} error={issues.name ?? undefined} />
              </>
            ) : (
              <>
                <TextRow label="名字" value={f.name} onChange={set("name")} />
                <TextRow
                  label={f.source === "local" ? "根目录" : pt.remoteRoot}
                  hint={f.source === "local" ? "本机上的绝对路径，通常是一个 git 仓库" : pt.remoteRootHint}
                  mono
                  wide
                  value={f.rootPath}
                  onChange={set("rootPath")}
                  placeholder="/home/me/code/app"
                  error={issues.rootPath ?? undefined}
                />
                <TextAreaRow label="说明" value={f.description} onChange={set("description")} rows={3} />
              </>
            )}
          </FormRows>
          {f.source === "clone" && <p className="muted small">{pt.sshFirst}</p>}
          <ErrorBox error={create.error ?? clone.error} />
          {clone.error && <p className="muted small">{pt.noRetry}</p>}
          <div className="actions-row">
            <Button variant="primary" type="submit" disabled={!ready || pending}>
              {pending ? t.common.saving : f.source === "clone" ? pt.cloneSubmit : "登记"}
            </Button>
          </div>
          {ticket && <CloneProgress key={ticket.effectId ?? ticket.targetPath} ticket={ticket} projects={projects} />}
        </div>
      </Section>
    </form>
  );
}

/** 一次 clone 的进度：进度条、阶段，成功后链到项目；进度只在内存里，拿不到时写明。 */
export function CloneProgress({ ticket, projects }: { ticket: CloneTicket; projects: readonly Project[] }) {
  const { queryClient } = useServices();
  // 刚发出去：动作排在这台机器的队列里（前面可能还有探测、连接），开始跑了进度里才有这一次。
  // 等它出现，最多等 CLONE_WAIT_MS；还没有就当进度丢了（平台重启过，或者动作没跑就失败了：失败另有通知）。
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setGaveUp(true), CLONE_WAIT_MS);
    return () => clearTimeout(t);
  }, []);
  const [found, setFound] = useState(false);
  const clones = useMachineClones(ticket.machineId, !found && !gaveUp);
  const items = clones.data?.items ?? [];
  const item = ticket.effectId ? items.find((c) => c.effectId === ticket.effectId) : items.find((c) => c.targetPath === ticket.targetPath);
  const done = item?.state === "succeeded";
  useEffect(() => {
    if (item && !found) setFound(true);
  }, [item, found]);
  // 成功了：项目是 core 登记的，事件流会更新列表；这里再拉一次兜底
  useEffect(() => {
    if (done) void queryClient.invalidateQueries({ queryKey: qk.projects() });
  }, [done, queryClient]);
  if (!item) {
    return (
      <div className="clone-progress" role="status">
        <p className="muted small">{gaveUp ? pt.lost : pt.queued}</p>
      </div>
    );
  }
  const pct = clonePercent(item);
  const projectId = done ? clonedProject(projects, item) : null;
  return (
    <div className="clone-progress" role="status">
      {item.state !== "failed" && (
        <div className="progress-line">
          <div className="progress" role="progressbar" aria-label={pt.running} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
            <span style={{ width: `${pct ?? 0}%` }} />
          </div>
          {pct !== null && <span className="val">{pct}%</span>}
        </div>
      )}
      <p className={item.state === "failed" ? "clone-failed small" : "small"}>{cloneStatusText(item)}</p>
      {item.state === "failed" && <p className="muted small">{pt.noRetry}</p>}
      {projectId && (
        <a className="link small" href={links.settings("projects", projectId)}>
          打开这个项目
        </a>
      )}
    </div>
  );
}
