// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 项目：登记、修改文档规则和要复制的被忽略文件；检查命令和初始化命令的列表和提议（批准在收件箱里）。
import { useState } from "react";
import type { CheckRunOn, CommandConfig, CommandConfigKind, Project } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useCommandConfigs, useProjects } from "../../api/queries.ts";
import { CheckField, NumberField, SelectField, TextArea, TextField } from "../../components/fields.tsx";
import { Empty, ErrorBox, Loading, StatusBadge, Time } from "../../components/ui.tsx";
import { DEFAULT_RUN_ON, RUN_ON_LABEL, runOnOf, runOnText } from "../../lib/checkRunOn.ts";
import { splitLines } from "../../lib/format.ts";
import { links, navigate } from "../../lib/router.ts";
import { commandConfigKind, commandConfigStatus, label, t } from "../../i18n/zh.ts";

function createdProjectId(result: unknown): string | null {
  const r = result as { projectId?: unknown; id?: unknown } | null | undefined;
  if (r && typeof r.projectId === "string") return r.projectId;
  if (r && typeof r.id === "string") return r.id;
  return null;
}

function ProjectCreate() {
  const [name, setName] = useState("");
  const [rootPath, setRootPath] = useState("");
  const [description, setDescription] = useState("");
  const create = useCommand(() => commands.projectCreate({ name: name.trim(), rootPath: rootPath.trim(), description }), {
    invalidate: () => [qk.projects()],
    onSuccess: (res) => navigate(links.settings("projects", createdProjectId(res.result))),
  });
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && rootPath.trim()) create.mutate();
      }}
    >
      <h2>登记项目</h2>
      <TextField label="名字" value={name} onChange={setName} />
      <TextField label="根目录" hint="本机上的绝对路径，通常是一个 git 仓库" value={rootPath} onChange={setRootPath} placeholder="/home/me/code/app" />
      <TextArea label="说明" value={description} onChange={setDescription} rows={3} />
      <ErrorBox error={create.error} />
      <div className="actions-row">
        <button type="submit" className="primary" disabled={!name.trim() || !rootPath.trim() || create.isPending}>
          {create.isPending ? t.common.saving : "登记"}
        </button>
      </div>
    </form>
  );
}

function ProjectEditor({ project }: { project: Project }) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [defaultBranch, setDefaultBranch] = useState(project.defaultBranch);
  const [docRules, setDocRules] = useState(project.docRules.join("\n"));
  const [copyIgnored, setCopyIgnored] = useState(project.copyIgnoredFiles.join("\n"));
  const body: Parameters<typeof commands.projectUpdate>[1] = {};
  if (name.trim() !== project.name) body.name = name.trim();
  if (description !== project.description) body.description = description;
  if (defaultBranch.trim() !== project.defaultBranch) body.defaultBranch = defaultBranch.trim();
  const rules = splitLines(docRules);
  if (rules.join("\n") !== project.docRules.join("\n")) body.docRules = rules;
  const copies = splitLines(copyIgnored);
  if (copies.join("\n") !== project.copyIgnoredFiles.join("\n")) body.copyIgnoredFiles = copies;
  const changed = Object.keys(body).length > 0;
  const save = useCommand(() => commands.projectUpdate(project.id, body), { invalidate: () => [qk.projects(), qk.project(project.id)] });
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) save.mutate();
      }}
    >
      <div className="section-head">
        <h2>{project.name}</h2>
        <code className="muted">{project.rootPath}</code>
        {!project.isGitRepo && <span className="tag">不是 git 仓库</span>}
      </div>
      <div className="form-row">
        <TextField label="名字" value={name} onChange={setName} />
        <TextField label="默认分支" value={defaultBranch} onChange={setDefaultBranch} />
      </div>
      <TextArea label="说明" value={description} onChange={setDescription} rows={2} />
      <div className="form-row">
        <TextArea
          label="文档规则"
          hint="每行一个 glob。匹配的文件算文档：Dot 能直接读，Agent 改动它们时会给出 diff。"
          value={docRules}
          onChange={setDocRules}
          rows={6}
          mono
        />
        <TextArea
          label="要复制的被忽略文件"
          hint="每行一个相对路径（比如 .env.local）。新建 worktree 时从项目根目录复制过去。"
          value={copyIgnored}
          onChange={setCopyIgnored}
          rows={6}
          mono
        />
      </div>
      <ErrorBox error={save.error} />
      <div className="actions-row">
        <button type="submit" className="primary" disabled={!changed || save.isPending}>
          {save.isPending ? t.common.saving : t.common.save}
        </button>
      </div>
    </form>
  );
}

const KINDS: { value: CommandConfigKind; label: string }[] = [
  { value: "check", label: commandConfigKind.check },
  { value: "init", label: commandConfigKind.init },
];

function ProposeCommand({ projectId, configs, replacing, onClear }: { projectId: string; configs: CommandConfig[]; replacing: CommandConfig | null; onClear: () => void }) {
  const [kind, setKind] = useState<CommandConfigKind>(replacing?.kind ?? "check");
  const [name, setName] = useState(replacing?.name ?? "");
  const [commandLine, setCommandLine] = useState(replacing?.commandLine ?? "");
  const [timeoutSec, setTimeoutSec] = useState<number | null>(replacing?.timeoutSec ?? null);
  const [runOn, setRunOn] = useState<CheckRunOn>((replacing && runOnOf(replacing)) ?? { ...DEFAULT_RUN_ON });
  const [sent, setSent] = useState(false);
  const toggle = (k: keyof CheckRunOn) => (v: boolean) => setRunOn((r) => ({ ...r, [k]: v }));
  const propose = useCommand(
    () =>
      commands.commandConfigPropose(projectId, {
        kind,
        name: name.trim(),
        commandLine: commandLine.trim(),
        timeoutSec: timeoutSec && timeoutSec > 0 ? Math.round(timeoutSec) : undefined,
        // 运行时机只对检查命令有意义（6.4）。
        runOn: kind === "check" ? { ...runOn, readOnlyAgents: runOn.afterReport && runOn.readOnlyAgents } : undefined,
        replaces: replacing?.id ?? null,
      }),
    {
      invalidate: () => [qk.commandConfigs(projectId), qk.requests({ status: "pending" })],
      onSuccess: () => {
        setSent(true);
        setName("");
        setCommandLine("");
        setTimeoutSec(null);
        setRunOn({ ...DEFAULT_RUN_ON });
        onClear();
      },
    },
  );
  const ok = name.trim() && commandLine.trim();
  return (
    <form
      className="form card"
      style={{ padding: 12, maxWidth: "none" }}
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) propose.mutate();
      }}
    >
      <div className="section-head">
        <h3>{replacing ? `修改"${replacing.name}"` : "提议一条命令"}</h3>
        {replacing && <button type="button" className="link small" onClick={onClear}>改为新增</button>}
      </div>
      <div className="form-row">
        <SelectField label="种类" value={kind} options={KINDS} onChange={setKind} />
        <TextField label="名字" value={name} onChange={setName} placeholder="比如 单元测试" />
        <NumberField label="超时（秒）" hint="为空用设置里的默认值" value={timeoutSec} min={1} step={1} onChange={setTimeoutSec} />
      </div>
      <TextField label="命令" hint="一行，由平台的 shell 执行（Linux/macOS 用 sh -c，Windows 用 PowerShell）" value={commandLine} onChange={setCommandLine} placeholder="pnpm test" />
      {kind === "check" && (
        <fieldset className="form-row" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="muted small">在哪些情况下跑</legend>
          <CheckField label={RUN_ON_LABEL.afterReport.label} hint={RUN_ON_LABEL.afterReport.hint} checked={runOn.afterReport} onChange={toggle("afterReport")} />
          {runOn.afterReport && (
            <CheckField label={RUN_ON_LABEL.readOnlyAgents.label} hint={RUN_ON_LABEL.readOnlyAgents.hint} checked={runOn.readOnlyAgents} onChange={toggle("readOnlyAgents")} />
          )}
          <CheckField label={RUN_ON_LABEL.beforeMerge.label} hint={RUN_ON_LABEL.beforeMerge.hint} checked={runOn.beforeMerge} onChange={toggle("beforeMerge")} />
        </fieldset>
      )}
      <p className="muted small" style={{ margin: 0 }}>提议后会进收件箱等你批准；{replacing ? "批准后取代原来那条。" : "批准前不会执行。"}</p>
      <ErrorBox error={propose.error} />
      <div className="actions-row">
        <button type="submit" className="primary" disabled={!ok || propose.isPending}>提议</button>
        {sent && <span className="muted small">已提议，到<a href={links.inbox()}>收件箱</a>批准</span>}
        {configs.length === 0 && <span className="muted small">这个项目还没有命令</span>}
      </div>
    </form>
  );
}

/** 列表里"什么时候跑"一栏：检查命令按运行时机，初始化命令固定在新建工作区时。 */
function whenText(c: CommandConfig): string {
  const r = runOnOf(c);
  return r ? runOnText(r) : "新建工作区时";
}

function CommandConfigs({ projectId }: { projectId: string }) {
  const configs = useCommandConfigs(projectId);
  const [replacing, setReplacing] = useState<CommandConfig | null>(null);
  const items = [...(configs.data?.items ?? [])].sort((a, b) => a.kind.localeCompare(b.kind) || b.updatedAt.localeCompare(a.updatedAt));
  return (
    <div className="section" style={{ marginTop: 20 }}>
      <h2>检查命令和初始化命令</h2>
      <ErrorBox error={configs.error} />
      {configs.isPending ? (
        <Loading />
      ) : items.length === 0 ? (
        <Empty>还没有命令</Empty>
      ) : (
        <table className="grid" style={{ marginBottom: 10 }}>
          <thead>
            <tr>
              <th>种类</th>
              <th>名字</th>
              <th>命令</th>
              <th>超时</th>
              <th>什么时候跑</th>
              <th>状态</th>
              <th>更新</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((c) => (
              <tr key={c.id}>
                <td>{label(commandConfigKind, c.kind)}</td>
                <td>{c.name}</td>
                <td><code>{c.commandLine}</code></td>
                <td>{c.timeoutSec} 秒</td>
                <td className="small">{whenText(c)}</td>
                <td><StatusBadge status={c.status} text={label(commandConfigStatus, c.status)} /></td>
                <td><Time iso={c.updatedAt} /></td>
                <td className="actions">
                  {(c.status === "approved" || c.status === "proposed") && (
                    <button type="button" className="small" onClick={() => setReplacing(c)}>
                      {t.common.edit}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ProposeCommand
        key={replacing?.id ?? "new"}
        projectId={projectId}
        configs={items}
        replacing={replacing}
        onClear={() => setReplacing(null)}
      />
    </div>
  );
}

export function ProjectsSettings({ itemId }: { itemId: string | null }) {
  const projects = useProjects();
  const list = projects.data?.items ?? [];
  const selected = itemId === "new" ? null : (list.find((p) => p.id === itemId) ?? list[0] ?? null);
  return (
    <div className="two-col">
      <div className="card">
        <ul className="list">
          {list.map((p) => (
            <li key={p.id}>
              <a href={links.settings("projects", p.id)} className={selected?.id === p.id ? "active" : undefined}>
                <div className="title"><span>{p.name}</span></div>
                <div className="sub"><code>{p.rootPath}</code></div>
              </a>
            </li>
          ))}
          <li>
            <a href={links.settings("projects", "new")} className={itemId === "new" || (!list.length && !projects.isPending) ? "active" : undefined}>
              ＋ 登记项目
            </a>
          </li>
        </ul>
        <ErrorBox error={projects.error} />
      </div>
      <div>
        {projects.isPending ? (
          <Loading />
        ) : itemId === "new" || !selected ? (
          <ProjectCreate />
        ) : (
          <>
            <ProjectEditor key={`${selected.id}:${selected.updatedAt}`} project={selected} />
            <CommandConfigs projectId={selected.id} />
          </>
        )}
      </div>
    </div>
  );
}
