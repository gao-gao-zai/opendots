// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 项目：登记、修改文档规则和要复制的被忽略文件；检查命令和初始化命令的列表和提议（批准在收件箱里）。
// 样子：上面一组项目（点一个在下面改它），下面是选中项目的设置行、命令列表和提议命令的表单。
import { useState } from "react";
import type { CheckRunOn, CommandConfig, CommandConfigKind, Project } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useCommandConfigs, useProjects } from "../../api/queries.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { FormRows, NumberRow, PickRow, SelectRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Row, Rows, Section } from "../../components/Layout.tsx";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { Empty, ErrorBox, Loading, Time } from "../../components/ui.tsx";
import { DEFAULT_RUN_ON, RUN_ON_LABEL, runOnOf, runOnText } from "../../lib/checkRunOn.ts";
import { splitLines } from "../../lib/format.ts";
import { links, navigate } from "../../lib/router.ts";
import { commandConfigKind, commandConfigStatus, label, t } from "../../i18n/zh.ts";
import { SaveFooter } from "./SettingFields.tsx";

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
      <Section title="登记项目">
        <div className="set-stack">
          <FormRows>
            <TextRow label="名字" value={name} onChange={setName} />
            <TextRow label="根目录" hint="本机上的绝对路径，通常是一个 git 仓库" mono wide value={rootPath} onChange={setRootPath} placeholder="/home/me/code/app" />
            <TextAreaRow label="说明" value={description} onChange={setDescription} rows={3} />
          </FormRows>
          <ErrorBox error={create.error} />
          <div className="actions-row">
            <Button variant="primary" type="submit" disabled={!name.trim() || !rootPath.trim() || create.isPending}>
              {create.isPending ? t.common.saving : "登记"}
            </Button>
          </div>
        </div>
      </Section>
    </form>
  );
}

function ProjectEditor({ project }: { project: Project }) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [defaultBranch, setDefaultBranch] = useState(project.defaultBranch);
  const [docRules, setDocRules] = useState(project.docRules.join("\n"));
  const [copyIgnored, setCopyIgnored] = useState(project.copyIgnoredFiles.join("\n"));
  const [saved, setSaved] = useState(false);
  const body: Parameters<typeof commands.projectUpdate>[1] = {};
  if (name.trim() !== project.name) body.name = name.trim();
  if (description !== project.description) body.description = description;
  if (defaultBranch.trim() !== project.defaultBranch) body.defaultBranch = defaultBranch.trim();
  const rules = splitLines(docRules);
  if (rules.join("\n") !== project.docRules.join("\n")) body.docRules = rules;
  const copies = splitLines(copyIgnored);
  if (copies.join("\n") !== project.copyIgnoredFiles.join("\n")) body.copyIgnoredFiles = copies;
  const changed = Object.keys(body).length > 0;
  const save = useCommand(() => commands.projectUpdate(project.id, body), {
    invalidate: () => [qk.projects(), qk.project(project.id)],
    onSuccess: () => setSaved(true),
  });
  // 一改就不再显示“已保存”
  const edit = (set: (v: string) => void) => (v: string) => {
    setSaved(false);
    set(v);
  };
  const reset = () => {
    setName(project.name);
    setDescription(project.description);
    setDefaultBranch(project.defaultBranch);
    setDocRules(project.docRules.join("\n"));
    setCopyIgnored(project.copyIgnoredFiles.join("\n"));
  };
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) save.mutate();
      }}
    >
      <div className="set-item-head">
        <h2>{project.name}</h2>
        {!project.isGitRepo && <Tag>不是 git 仓库</Tag>}
      </div>
      <p className="set-item-note mono">{project.rootPath}</p>
      <Section title="基本信息">
        <FormRows>
          <TextRow label="名字" value={name} onChange={edit(setName)} />
          <TextRow label="默认分支" mono value={defaultBranch} onChange={edit(setDefaultBranch)} />
          <TextAreaRow label="说明" value={description} onChange={edit(setDescription)} rows={2} />
        </FormRows>
      </Section>
      <Section title="文档和被忽略的文件">
        <FormRows>
          <TextAreaRow
            label="文档规则"
            hint="每行一个 glob。匹配的文件算文档：Dot 能直接读，Agent 改动它们时会给出 diff。"
            value={docRules}
            onChange={edit(setDocRules)}
            rows={6}
            mono
          />
          <TextAreaRow
            label="要复制的被忽略文件"
            hint="每行一个相对路径（比如 .env.local）。新建 worktree 时从项目根目录复制过去。"
            value={copyIgnored}
            onChange={edit(setCopyIgnored)}
            rows={6}
            mono
          />
        </FormRows>
      </Section>
      <SaveFooter dirty={changed} changes={Object.keys(body).length} pending={save.isPending} saved={saved} error={save.error} onReset={reset} />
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
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) propose.mutate();
      }}
    >
      <Section
        title={replacing ? `修改"${replacing.name}"` : "提议一条命令"}
        desc={`提议后会进收件箱等你批准；${replacing ? "批准后取代原来那条。" : "批准前不会执行。"}`}
        actions={
          replacing && (
            <button type="button" className="link small" onClick={onClear}>
              改为新增
            </button>
          )
        }
      >
        <div className="set-stack">
          <FormRows>
            <SelectRow label="种类" value={kind} options={KINDS} onChange={setKind} />
            <TextRow label="名字" value={name} onChange={setName} placeholder="比如 单元测试" />
            <TextRow
              label="命令"
              hint="一行，由平台的 shell 执行（Linux/macOS 用 sh -c，Windows 用 PowerShell）"
              mono
              wide
              value={commandLine}
              onChange={setCommandLine}
              placeholder="pnpm test"
            />
            <NumberRow label="超时" ariaLabel="超时（秒）" hint="为空用设置里的默认值" unit="秒" value={timeoutSec} min={1} step={1} onChange={setTimeoutSec} />
          </FormRows>
          {kind === "check" && (
            <fieldset className="set-fieldset">
              <legend>在哪些情况下跑</legend>
              <FormRows>
                <PickRow label={RUN_ON_LABEL.afterReport.label} hint={RUN_ON_LABEL.afterReport.hint} checked={runOn.afterReport} onChange={toggle("afterReport")} />
                {runOn.afterReport && (
                  <PickRow label={RUN_ON_LABEL.readOnlyAgents.label} hint={RUN_ON_LABEL.readOnlyAgents.hint} checked={runOn.readOnlyAgents} onChange={toggle("readOnlyAgents")} />
                )}
                <PickRow label={RUN_ON_LABEL.beforeMerge.label} hint={RUN_ON_LABEL.beforeMerge.hint} checked={runOn.beforeMerge} onChange={toggle("beforeMerge")} />
              </FormRows>
            </fieldset>
          )}
          <ErrorBox error={propose.error} />
          <div className="actions-row">
            <Button variant="primary" type="submit" disabled={!ok || propose.isPending}>
              提议
            </Button>
            {sent && (
              <span className="muted small">
                已提议，到<a href={links.inbox()}>收件箱</a>批准
              </span>
            )}
            {configs.length === 0 && <span className="muted small">这个项目还没有命令</span>}
          </div>
        </div>
      </Section>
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
    <>
      <Section title="检查命令和初始化命令" count={configs.isPending ? null : items.length}>
        <ErrorBox error={configs.error} />
        {configs.isPending ? (
          <Loading />
        ) : (
          <FormRows>
            {items.length === 0 ? (
              <Empty>还没有命令</Empty>
            ) : (
              items.map((c) => (
                <div className="set-row set-item" key={c.id}>
                  <div className="lab">
                    <div className="h">
                      {c.name}
                      <span className="set-sep">·</span>
                      <span className="set-sub-inline">{label(commandConfigKind, c.kind)}</span>
                    </div>
                    <div className="d">
                      <code className="set-cmd">{c.commandLine}</code>
                    </div>
                    <div className="d">
                      超时 {c.timeoutSec} 秒<span className="set-sep">·</span>
                      {whenText(c)}
                    </div>
                  </div>
                  <div className="set-row-meta set-meta-stack">
                    <StatusDot status={c.status} label={label(commandConfigStatus, c.status)} />
                    <span className="set-time">
                      <Time iso={c.updatedAt} />
                    </span>
                  </div>
                  <div className="set-row-actions">
                    {c.status === "approved" || c.status === "proposed" ? (
                      <Button size="sm" onClick={() => setReplacing(c)}>
                        {t.common.edit}
                      </Button>
                    ) : (
                      <span className="set-btn-slot" />
                    )}
                  </div>
                </div>
              ))
            )}
          </FormRows>
        )}
      </Section>
      <ProposeCommand key={replacing?.id ?? "new"} projectId={projectId} configs={items} replacing={replacing} onClear={() => setReplacing(null)} />
    </>
  );
}

export function ProjectsSettings({ itemId }: { itemId: string | null }) {
  const projects = useProjects();
  const list = projects.data?.items ?? [];
  const selected = itemId === "new" ? null : (list.find((p) => p.id === itemId) ?? list[0] ?? null);
  const creating = itemId === "new" || (!list.length && !projects.isPending);
  return (
    <>
      <Section
        title="项目"
        count={projects.isPending ? null : list.length}
        actions={
          !creating && (
            <ButtonLink size="sm" icon="plus" href={links.settings("projects", "new")}>
              登记项目
            </ButtonLink>
          )
        }
      >
        <ErrorBox error={projects.error} />
        {list.length > 0 && (
          <FormRows>
            <Rows>
              {list.map((p) => (
                <Row
                  key={p.id}
                  href={links.settings("projects", p.id)}
                  selected={selected?.id === p.id}
                  icon="folder"
                  title={p.name}
                  sub={<span className="mono">{p.rootPath}</span>}
                  titleAttr={p.rootPath}
                  chevron
                />
              ))}
            </Rows>
          </FormRows>
        )}
      </Section>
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
    </>
  );
}
