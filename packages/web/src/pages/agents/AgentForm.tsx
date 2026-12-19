// SPDX-License-Identifier: GPL-3.0-or-later
// 你直接新建 Agent（m2-spec 6.1）：选项目和工作区，或者先新开 worktree；预设写明实际含义；模型从条目的模型列表里选。
// 里程碑 4（m4-spec 11.2）：先选外部智能体（只列启用、可用的，默认是设置里的默认条目）；档位一列按条目标出不支持的、
// 降档后实际用的（"降为只读"标签），整列下面一行选中那一档实际的约束强度；联网开关的说明按这一档关不关得住网写，
// 关不住网的开关画成开着、不能点。
// 你自己建的不要派活批准：提交表单就是批准（D-135 第 3 点防的是 Dot 被注入）。也没有权限上限：你就是最高一层（D-45）。
// 样子和新建 Dot 一样（设置页那种成组的行，960 栏）：分几块，名字和说明在左、控件在右；权限预设是一列单选行；
// 点了提交才把没填好的标在字段下面；底部是主按钮和取消（pages/settings/SettingFields.tsx 的 useSubmitAttempt、CreateFooter）。
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { enforcement, runtimeKindLabel } from "@opendots/contracts";
import type { AgentPreset, AgentRuntime } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMachines } from "../../api/machines.ts";
import { useProjects, useSettings, useSystem, useWorkspaces } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { Segmented } from "../../components/Controls.tsx";
import { FieldRow, FormRows, SelectRow, SwitchRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { agentForm as tf, label, levelMeaning, networkMeaning, preset as presetLabel, workspaceStatus } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import { CreateFooter, useSubmitAttempt } from "../settings/SettingFields.tsx";
import { useWorkspaceOwners, workspaceOptionLabel } from "../settings/workspaceNames.ts";
import {
  EMPTY_AGENT_FORM,
  LEGACY_CODEX,
  agentCreateBody,
  agentFormIssues,
  chosenRuntime,
  formMachineId,
  hostMachineOptions,
  machineRuntimes,
  noSandboxOf,
  onlyFullAccess,
  projectOptionLabel,
  switchHostMachine,
  levelChoices,
  levelNote,
  hostLevelChoices,
  hostPresetLabel,
  hostPresetMeaning,
  resultId,
  runtimeEfforts,
  runtimeModels,
  selectableWorkspaces,
  switchExecutionKind,
  workspaceCreateBody,
} from "./agentForm.ts";
import type { AgentFormState, LevelChoice } from "./agentForm.ts";

/**
 * 档位一列里的一行（照 PickRow 的样子，多了"不支持"时灰掉）：名字后面标"降为只读""不支持"，下面一行这一档的意思。
 * 约束强度不在每一行里重复，写在整列下面一次（levelNote）。
 */
function LevelRow({ c, checked, onPick, host = false, builtin = false }: { c: LevelChoice; checked: boolean; onPick: (level: AgentPreset) => void; host?: boolean; builtin?: boolean }) {
  const off = c.actual === null;
  const builtinAsk = host && builtin && c.level === "ask";
  const down = !c.supported && c.actual !== null ? c.actual : null;
  const cls = ["set-row set-pick ag-level", checked ? "is-on" : "", off ? "is-off" : "", c.level === "full_access" && checked ? "set-pick-danger" : ""];
  return (
    <label className={cls.filter(Boolean).join(" ")}>
      <input type="radio" name="preset" checked={checked} disabled={off} onChange={() => onPick(c.level)} />
      <span className="lab">
        <span className="h">
          {builtinAsk ? presetLabel.ask : host ? hostPresetLabel[c.level] : presetLabel[c.level]}
          {down && <span className="tag">{tf.downTo(presetLabel[down])}</span>}
          {off && <span className="tag">{tf.unsupported}</span>}
        </span>
        <span className="d">{builtinAsk ? "在本任务的受管目录内写入或运行命令前，须逐步批准。" : host ? hostPresetMeaning[c.level] : levelMeaning[c.level]}</span>
      </span>
    </label>
  );
}

/** 这一档关不住网（m4-spec 3.4）：联网开关画成开着、不能点。 */
function networkForced(rt: Parameters<typeof enforcement>[0], level: AgentPreset | null): boolean {
  return !!level && enforcement(rt, level, false).network === "open";
}

/** 联网开关的说明：这一档关得住网的写"默认不联网"，关不住的写明（m4-spec 3.2、3.4）。 */
function networkHint(rt: Parameters<typeof enforcement>[0], level: AgentPreset | null): string {
  if (!level) return tf.networkDefault;
  const e = enforcement(rt, level, false).network;
  if (e === "blocked") return tf.networkDefault;
  if (level === "full_access") return tf.networkFullAccess;
  return e === "web_tools_only" ? tf.networkWebToolsOnly : tf.networkOpen;
}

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

export function AgentForm({ initialKind = "workspace" }: { initialKind?: AgentFormState["executionKind"] }) {
  const [f, setF] = useState<AgentFormState>(() => switchExecutionKind(EMPTY_AGENT_FORM, initialKind));
  const host = f.executionKind === "host";
  const set = <K extends keyof AgentFormState>(k: K, v: AgentFormState[K]) => setF((x) => ({ ...x, [k]: v }));
  const projects = useProjects();
  const workspaces = useWorkspaces(f.projectId ? { projectId: f.projectId } : {});
  const system = useSystem();
  const ownerOf = useWorkspaceOwners();
  const settings = useSettings();
  const machines = useMachines();
  const machineList = machines.data?.items ?? [];
  const projectList = projects.data?.items ?? [];
  // 里程碑 7（m7-spec 11.1、13.2）：Agent 在哪台机器上；条目只列这台机器的
  const machineId = formMachineId(f, projectList);
  const machine = machineId ? (machineList.find((m) => m.id === machineId) ?? null) : null;
  const machineLabel = machineId ? (machine?.name ?? machineId) : null;
  const all = workspaces.data?.items ?? [];
  const usable = f.projectId ? selectableWorkspaces(all, f.projectId) : [];
  const chosen = all.find((w) => w.id === f.workspaceId);
  // 条目：老的后台没有 runtimes（undefined），只当 Codex，不给选
  const runtimes = system.data?.runtimes;
  const usableRts = machineRuntimes(runtimes, f.executionKind, machineId);
  const rt: AgentRuntime | null = chosenRuntime(usableRts, f.runtimeId, settings.data?.agents.defaultRuntime);
  const levelRt = rt ?? LEGACY_CODEX;
  // 里程碑 7（m7-spec 8.3）：服务器上的 Codex 没有沙箱时只剩完全访问，表单上写明风险（提交表单就是批准，N1）
  const noSandbox = noSandboxOf(machine, rt);
  const baseLevels = host ? hostLevelChoices(rt, f.network) : levelChoices(levelRt, f.network);
  const levels = noSandbox?.state === "unavailable" ? onlyFullAccess(baseLevels) : baseLevels;
  const picked = levels.find((c) => c.level === f.preset);
  const actual = picked?.actual ?? null;
  const enfNote = levelNote(levels, actual ? f.preset : null);
  const netForced = networkForced(levelRt, actual);
  const issues = agentFormIssues(f, all, { runtimes, runtime: rt, noSandboxWhere: noSandbox?.state === "unavailable" ? noSandbox.where : null });
  const attempt = useSubmitAttempt(issues);
  const models = runtimeModels(rt, system.data?.codex.models ?? []);
  const efforts = runtimeEfforts(rt);
  const create = useCommand(() => commands.agentCreate(agentCreateBody(f, f.workspaceId, rt?.id)), {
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
          <FieldRow label="执行目标" hint="任务开始后不能切换执行目标">
            <Segmented<AgentFormState["executionKind"]>
              label="执行目标"
              value={f.executionKind}
              onChange={(kind) => setF((x) => switchExecutionKind(x, kind))}
              options={[{ value: "workspace", label: "项目任务" }, { value: "host", label: "电脑任务" }]}
            />
          </FieldRow>
          {host ? (
            <>
              {(machineList.length > 0 || f.machineId) && (
                <SelectRow
                  label="在哪台机器上"
                  hint={machineLabel ? tf.hostOnMachine(machineLabel) : tf.hostOnLocal}
                  value={f.machineId}
                  onChange={(v) => setF((x) => switchHostMachine(x, v))}
                  options={hostMachineOptions(machineList, f.machineId)}
                />
              )}
              <div className="set-row set-row-note">
                <p>无需项目或工作区。平台会分配专用工作目录；工作文件保留到你显式清理。默认只读、关闭外部联网。</p>
              </div>
            </>
          ) : <>
          <SelectRow
            label="项目"
            hint={machineLabel ? tf.projectOnMachine(machineLabel) : undefined}
            value={f.projectId}
            onChange={(v) => setF((x) => ({ ...x, projectId: v, workspaceId: "", runtimeId: "", model: "", reasoningEffort: "" }))}
            options={[{ value: "", label: "选一个项目" }, ...projectList.map((p) => ({ value: p.id, label: projectOptionLabel(p, machineList) }))]}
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
          </>}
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

      <Section title="外部智能体">
        <FormRows>
          {(runtimes !== undefined || host) && (
            <SelectRow
              label="智能体"
              hint={
                rt
                  ? tf.runtimeHint(runtimeKindLabel(rt), rt.status.version)
                  : machineLabel
                    ? tf.runtimeNoneOnMachine(machineLabel, host)
                    : host
                      ? "此电脑尚无已验证支持电脑任务的智能体；请在设置里检测条目"
                      : tf.runtimeNone
              }
              value={rt?.id ?? ""}
              disabled={!rt}
              onChange={(v) => setF((x) => ({ ...x, runtimeId: v, model: "", reasoningEffort: "", ...(host ? { preset: "read_only" as const, network: false } : {}) }))}
              error={attempt.errorOf("runtimeId")}
              options={rt ? usableRts.map((r) => ({ value: r.id, label: r.name })) : [{ value: "", label: tf.runtimeEmpty }]}
            />
          )}
          <SelectRow
            label="模型"
            hint={models.length ? undefined : tf.modelsNone}
            value={f.model}
            onChange={(v) => set("model", v)}
            options={[{ value: "", label: rt?.defaultModel ? tf.defaultModelNamed(rt.defaultModel) : tf.defaultModel }, ...models.map((m) => ({ value: m, label: m }))]}
          />
          {efforts.length > 0 && (
            <SelectRow
              label="推理强度"
              value={f.reasoningEffort}
              onChange={(v) => set("reasoningEffort", v)}
              options={[{ value: "", label: "默认" }, ...efforts.map((e) => ({ value: e, label: e }))]}
            />
          )}
        </FormRows>
      </Section>

      <Section title="权限">
        <div className="set-stack">
          <FormRows>
            <div role="radiogroup" aria-label="档位" className="set-radios">
              {levels.map((c) => (
                <LevelRow key={c.level} c={c} checked={f.preset === c.level} onPick={(l) => set("preset", l)} host={host} builtin={rt?.kind === "builtin"} />
              ))}
            </div>
            {enfNote && (
              <div className="set-row set-row-note">
                <p className="ag-level-note">{tf.enforcementOn(rt?.name ?? "Codex", enfNote)}</p>
              </div>
            )}
            {noSandbox?.state === "unavailable" && (
              <div className="set-row set-row-note">
                <div className="notice danger">
                  <strong>{tf.noSandboxTitle}</strong>
                  {noSandbox.risk}
                  {tf.noSandboxDirect}
                </div>
              </div>
            )}
            {noSandbox?.state === "probing" && (
              <div className="set-row set-row-note">
                <p className="muted small">{tf.sandboxProbing(noSandbox.name)}</p>
              </div>
            )}
            {attempt.errorOf("preset") && (
              <div className="set-row set-row-note">
                <p className="set-row-msg">{attempt.errorOf("preset")}</p>
              </div>
            )}
          </FormRows>
          <FormRows>
            <SwitchRow
              label="允许联网"
              hint={host && rt?.kind === "builtin" && rt.status.sandbox?.mode === "windows_mxc" ? "Windows MXC 的电脑任务仅支持离线。" : networkHint(levelRt, actual)}
              checked={f.network || netForced}
              disabled={netForced || (host && rt?.kind === "builtin" && rt.status.sandbox?.mode === "windows_mxc")}
              onChange={(v) => set("network", v)}
            />
            {f.network && !netForced && (
              <div className="set-row set-row-note">
                <div className="notice danger">{networkMeaning}</div>
              </div>
            )}
            {!host && <>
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
            </>}
          </FormRows>
        </div>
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
