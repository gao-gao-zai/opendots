// SPDX-License-Identifier: GPL-3.0-or-later
// 新建和修改 Dot：名字、职责说明、模型、绑定的项目、权限上限、编排指引（m1-spec 8）。
// 里程碑 2：新建总 Dot（只能有一个，提示可以设日花费上限，m2-spec 第 12 节第 31 题）、照总 Dot 的建议预填（3.2）、
// 专业 Dot 的巡检间隔（最小 5 分钟，超过缓存有效期当场提示，5.2）。
// 里程碑 5（m5-spec 2.1、4.11、11.2）："大脑"三选一：直接调模型 API（默认）、Codex、Claude。外部大脑时隐藏供应商、
// 接口地址、密钥这些，改选条目、模型（条目探测的模型加"用默认"）、思考强度、上下文窗口覆盖；用不了的条目灰着写原因；
// 选订阅登录的 Claude 条目时再显示一次 D-149 的条款提示；修改时改了大脑先弹确认框。
// "花费上限"（m5-spec 6.4）：每天、每月各一项，跟设置 / 不设 / 自己定金额；只有你能改。
// 样子和设置页一样：分几块，每块是成组的行（名字和说明在左，框在右；长文字上下排）。
// 新建时表单最后是主按钮和取消（和新建 Agent 一样，pages/settings/SettingFields.tsx 的 CreateFooter），点了提交才把没填好的标在字段下面；
// 修改时（设置 → Dot）有改动才在底部出现保存条（改了几项、还原、保存）。
import type { ChatDotCreation } from "./ChatDotCreation.ts";
import { useEffect, useState } from "react";
import type { AgentPreset, AgentRuntime, Dot, DotBrain } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMachineNames } from "../../api/machines.ts";
import { useDots, useProjects, useRequests, useSettings } from "../../api/queries.ts";
import { useRuntimeUserInstructions, useRuntimes } from "../../api/runtimes.ts";
import { useSkillPackages } from "../../api/skills.ts";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FieldRow, FormRows, NumberInput, NumberRow, PickRow, SelectRow, SwitchRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { ResponsibilityFields, TemplatePicker, clearProfileDraft } from "./ResponsibilityFields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { DOT_NAME_MAX_CHARS } from "../../lib/dotName.ts";
import { onMachineOf } from "../../lib/machineRefs.ts";
import { PATROL_MIN_INTERVAL_MIN } from "../../lib/patrol.ts";
import { dotProposalOf } from "../../lib/requests.ts";
import { links } from "../../lib/router.ts";
import type { DotCreateParams } from "../../lib/router.ts";
import { brainText, dotRole, preset as presetLabel, presetMeaning } from "../../i18n/zh.ts";
import { CreateFooter, SaveFooter, useSubmitAttempt } from "../settings/SettingFields.tsx";
import { brainEffortOptions, brainModelOptions, brainRuntimeHint, brainRuntimeOptions, brainUserInstructionsHint } from "./brainForm.ts";
import {
  EMPTY_CHIEF_FORM,
  EMPTY_DOT_FORM,
  computerAssistantForm,
  brainChanged,
  brainNeedsHandover,
  dotReadOnlyAck,
  dotCreateBody,
  dotFormIssues,
  dotPatrolCheck,
  dotUpdateBody,
  formFromDot,
  formFromProposal,
} from "./dotForm.ts";
import type { DotFormState } from "./dotForm.ts";
import { inheritLabel } from "./dotBudget.ts";
import { selectableDotSkills } from "./skillChoices.ts";
import { HostMachinePicks } from "./HostMachinePicks.tsx";
import type { CapForm, CapPeriod } from "./dotBudget.ts";

const PRESETS: AgentPreset[] = ["read_only", "workspace_write", "full_access"];
const KNOWN_PROVIDERS = ["anthropic", "openai", "google", "deepseek", "openrouter", "mistral", "xai", "ollama"];

/** 命令结果里新 Dot 的编号（服务端返回的 result 形状不固定，尽量取）。 */
function createdDotId(result: unknown): string | null {
  const r = result as { dotId?: unknown; id?: unknown } | null | undefined;
  if (r && typeof r.dotId === "string") return r.dotId;
  if (r && typeof r.id === "string") return r.id;
  return null;
}

/** 建总 Dot 时的说明和日花费上限的提示。 */
function ChiefNotes({ dailyCostUsd }: { dailyCostUsd: number | null | undefined }) {
  const cap = typeof dailyCostUsd === "number" ? `现在是每个 Dot 每天 ${dailyCostUsd} 美元。` : "现在没有设。";
  return (
    <div className="dot-form-notes">
      <div className="notice info">
        总 Dot 负责把你交代的事分给各个专业 Dot、跟进它们的进展。它不绑项目、不派 Agent、不合并分支；
        要新的专业 Dot 时，它会在收件箱里向你建议，由你决定建不建。总 Dot 只能有一个，建好后身份不能改。
      </div>
      <div className="notice">
        <strong>日花费上限：</strong>
        {cap}
        总 Dot 会唤醒其他 Dot，一件事可能引起好几个 Dot 的模型请求。可以在
        <a href={links.settings("budget")}>设置的"预算"</a>
        里设每个 Dot 每天、每月的上限和平台总的上限，到了就暂停并通知你；也可以在下面单独给这个 Dot 设。
      </div>
    </div>
  );
}

/** 修改时（没有"提交后才标"这一步）直接把上限的问题标在那一行下面。 */
function capError(issues: readonly { field: string | null; text: string }[], field: "dailyCap" | "monthlyCap"): string | undefined {
  return issues.find((x) => x.field === field)?.text;
}

const CAP_KIND_TEXT: Record<Exclude<CapForm["kind"], "inherit">, string> = { none: "不设", usd: "自己定" };

/** 一项花费上限：先选跟设置 / 不设 / 自己定，自己定时右边填金额。 */
function CapRow({
  period,
  value,
  onChange,
  inherit,
  error,
}: {
  period: CapPeriod;
  value: CapForm;
  onChange: (v: CapForm) => void;
  inherit: string;
  error?: string;
}) {
  const label = period === "daily" ? "每天" : "每月";
  return (
    <FieldRow label={label} hint={period === "daily" ? "按平台进程的本地时区，0 点翻篇" : "按平台进程的本地时区，每月 1 日翻篇"} error={error}>
      <span className="dot-cap">
        <select
          className="select"
          aria-label={`${label}的花费上限`}
          value={value.kind}
          onChange={(e) => onChange({ ...value, kind: e.target.value as CapForm["kind"] })}
        >
          <option value="inherit">{inherit}</option>
          <option value="none">{CAP_KIND_TEXT.none}</option>
          <option value="usd">{CAP_KIND_TEXT.usd}</option>
        </select>
        {value.kind === "usd" && (
          <NumberInput
            value={value.usd}
            onChange={(usd) => onChange({ ...value, usd })}
            min={0.01}
            step="any"
            prefix="$"
            fractionDigits={2}
            ariaLabel={`${label}的花费上限（美元）`}
            invalid={!!error}
          />
        )}
      </span>
    </FieldRow>
  );
}

/**
 * "大脑"一节：三选一；外部大脑时选条目（用不了的灰着，说明里写原因）、模型、强度、上下文窗口覆盖。
 * 换种类时条目选第一个能用的，模型和强度回到"用默认"。
 */
function BrainSection({
  form,
  update,
  runtimes,
  errorOf,
  originalAck = false,
}: {
  form: DotFormState;
  update: (patch: Partial<DotFormState>) => void;
  runtimes: readonly AgentRuntime[] | undefined;
  errorOf: (field: string) => string | undefined;
  /** 修改时这个 Dot 原来就勾着退路（收回时多说一句）。 */
  originalAck?: boolean;
}) {
  const kind = form.brainKind;
  const ack = form.readOnlyCommandsAck;
  const options = kind === "api" ? [] : brainRuntimeOptions(runtimes, kind, ack);
  const rt = runtimes?.find((r) => r.id === form.runtimeId) ?? null;
  const picked = options.find((o) => o.id === form.runtimeId) ?? null;
  const efforts = brainEffortOptions(rt, form.brainEffort);
  const switchKind = (k: DotBrain["kind"]) => {
    if (k === kind) {
      update({ brainKind: k });
      return;
    }
    // 先挑核对通过的；只有勾了退路的才挑核对没过的
    const opts = k === "api" ? [] : brainRuntimeOptions(runtimes, k, ack);
    const first = opts.find((o) => !o.reason && !o.fallback) ?? opts.find((o) => !o.reason) ?? null;
    update({ brainKind: k, runtimeId: first?.id ?? "", brainModel: "", brainEffort: "" });
  };
  const runtimeError = errorOf("runtimeId");
  const userInstructions = useRuntimeUserInstructions(kind === "codex" && form.runtimeId ? form.runtimeId : null);
  const uiHint = brainUserInstructionsHint(kind, userInstructions.data?.userInstructions);
  return (
    <Section title={brainText.formTitle} desc={brainText.formDesc}>
      <div className="set-stack">
        <FormRows>
          <div role="radiogroup" aria-label={brainText.formTitle} className="set-radios">
            {(["api", "codex", "claude"] as const).map((k) => (
              <PickRow key={k} type="radio" name="brain" label={brainText.kinds[k][0]} hint={brainText.kinds[k][1]} checked={kind === k} onChange={() => switchKind(k)} />
            ))}
          </div>
        </FormRows>
        {kind !== "api" && (
          <>
            {/* 外部大脑都还没有用真模型验收过：选的时候就照实写 */}
            <div className="notice brain-not-accepted">
              <p>{brainText.notAccepted}</p>
            </div>
            <p className="brain-runtimes-title">
              {brainText.runtime}：{brainText.runtimeHint}
            </p>
            <FormRows className={runtimeError ? "is-invalid" : undefined}>
              {options.length === 0 ? (
                <div className="set-row">
                  <span className="muted">{brainText.noRuntime(brainText.kindShort[kind])}</span>
                </div>
              ) : (
                <div role="radiogroup" aria-label={brainText.runtime} aria-invalid={runtimeError ? true : undefined} className="set-radios">
                  {options.map((o) => (
                    <PickRow
                      key={o.id}
                      type="radio"
                      name="brain-runtime"
                      label={o.name}
                      hint={
                        o.reason && o.fix ? (
                          // 用不了的写原因，后面给去条目卡片处理的链接（网页审查 FORM-1）
                          <>
                            {o.reason}{" "}
                            <a className="link" href={o.fix.href}>
                              {o.fix.label}
                            </a>
                          </>
                        ) : (
                          brainRuntimeHint(o)
                        )
                      }
                      disabled={!!o.reason && o.id !== form.runtimeId}
                      checked={form.runtimeId === o.id}
                      onChange={() => {
                        if (o.id !== form.runtimeId) update({ runtimeId: o.id, brainModel: "", brainEffort: "" });
                      }}
                    />
                  ))}
                </div>
              )}
              {runtimeError && <div className="set-row-msg">{runtimeError}</div>}
            </FormRows>
            {/* D-308 的退路（第 16 节第 23 题、11.2）：有核对没过的 Codex 条目（或者已经勾了）才出现，每个 Dot 单独勾 */}
            {kind === "codex" && (ack || options.some((o) => o.fallback)) && (
              <FormRows>
                <PickRow
                  label={brainText.ackLabel}
                  hint={ack && originalAck ? `${brainText.ackHint}${brainText.ackWithdraw}` : brainText.ackHint}
                  checked={ack}
                  onChange={(v) => update({ readOnlyCommandsAck: v })}
                  className={ack ? "set-pick-danger" : undefined}
                />
              </FormRows>
            )}
            <FormRows>
              <SelectRow
                label={brainText.model}
                hint={brainText.modelHint}
                value={form.brainModel}
                options={brainModelOptions(rt, form.brainModel)}
                onChange={(v) => update({ brainModel: v })}
              />
              {efforts.length > 1 && (
                <SelectRow label={brainText.effort} value={form.brainEffort} options={efforts} onChange={(v) => update({ brainEffort: v })} />
              )}
              <NumberRow
                label={brainText.contextWindow}
                ariaLabel="上下文窗口（token）"
                hint={brainText.contextWindowHint}
                unit="token"
                value={form.brainContextWindow}
                min={1}
                step={1}
                onChange={(v) => update({ brainContextWindow: v })}
                error={errorOf("brainContextWindow")}
              />
            </FormRows>
            {uiHint && (
              <div className="notice brain-user-instructions">
                <p>{uiHint}</p>
              </div>
            )}
            {picked?.subscription && (
              <div className="notice danger brain-terms">
                <p>{brainText.subscriptionTerms}</p>
                <p>{brainText.subscriptionCreds}</p>
                <p>
                  {brainText.kindShort.claude} · {brainText.subscriptionCost}
                </p>
              </div>
            )}
          </>
        )}
      </div>
    </Section>
  );
}

type ProposalState = "none" | "loading" | "applied" | "gone";

/** 照建议创建：请求还在等你回复才预填、带上 proposalRequestId；已经处理过的给出提示。 */
function useProposalPrefill(proposalId: string | undefined, apply: (f: (prev: DotFormState) => DotFormState) => void) {
  const pending = useRequests("pending");
  const [state, setState] = useState<ProposalState>(proposalId ? "loading" : "none");
  const r = pending.data?.items.find((x) => x.id === proposalId && x.kind === "dot_proposal") ?? null;
  useEffect(() => {
    if (state !== "loading" || !proposalId || pending.isPending) return;
    if (r) {
      apply((prev) => formFromProposal(dotProposalOf(r), r.id, prev));
      setState("applied");
    } else setState("gone");
  }, [state, proposalId, pending.isPending, r, apply]);
  return { state, request: r };
}

export function DotForm({
  dot,
  onDone,
  create: params,
  chat,
}: {
  chat?: ChatDotCreation | null;
  dot?: Dot;
  onDone?: (dotId: string | null) => void;
  create?: DotCreateParams;
}) {
  const chiefMode = !dot && params?.role === "chief";
  const settings = useSettings();
  const runtimes = useRuntimes();
  const computerTemplate = !dot && !chiefMode && params?.template === "computer-assistant";
  const [form, setForm] = useState<DotFormState>(() => (dot ? formFromDot(dot) : chiefMode ? EMPTY_CHIEF_FORM : computerTemplate ? computerAssistantForm(runtimes.data?.items, settings.data?.agents.defaultRuntime) : chat ? { ...EMPTY_DOT_FORM, name: chat.draft.name, charter: chat.draft.charter } : EMPTY_DOT_FORM));
  const [templateBrainInitialized, setTemplateBrainInitialized] = useState(!computerTemplate || (!runtimes.isPending && !settings.isPending));
  useEffect(() => {
    if (templateBrainInitialized || runtimes.isPending || settings.isPending) return;
    setTemplateBrainInitialized(true);
    const initial = computerAssistantForm(runtimes.data?.items, settings.data?.agents.defaultRuntime);
    if (initial.brainKind === "codex") setForm((f) => ({ ...f, brainKind: initial.brainKind, runtimeId: initial.runtimeId, brainModel: "", brainEffort: "" }));
  }, [templateBrainInitialized, runtimes.isPending, runtimes.data, settings.isPending, settings.data?.agents.defaultRuntime]);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const projects = useProjects();
  const machineNames = useMachineNames();
  const dots = useDots();
  const skills = useSkillPackages();
  const [confirmBrain, setConfirmBrain] = useState(false);
  const set = <K extends keyof DotFormState>(k: K, v: DotFormState[K]) => {
    if (["provider", "modelId", "reasoning", "baseUrl", "apiKeySecret", "contextWindow"].includes(k)) setTemplateBrainInitialized(true);
    setSavedAt(null);
    setForm((f) => ({ ...f, [k]: v }));
  };
  const updateForm = (patch: Partial<DotFormState>) => {
    // 用户已操作大脑选择后，异步条目查询不能覆盖它。
    setTemplateBrainInitialized(true);
    setSavedAt(null);
    setForm((f) => ({ ...f, ...patch }));
  };
  const proposal = useProposalPrefill(dot || chiefMode ? undefined : params?.proposal, setForm);
  const chief = form.role === "chief";
  const existingChief = dot ? null : (dots.data?.items.find((d) => d.role === "chief") ?? null);
  const defaultPatrol = settings.data?.patrol?.intervalMin ?? 15;
  const apiBrain = form.brainKind === "api";
  const patrolCheck = chief ? null : dotPatrolCheck(form, defaultPatrol);

  const create = useCommand(() => commands.dotCreate(dotCreateBody(form)), {
    invalidate: () => [qk.dots(), qk.requests({ status: "pending" })],
    onSuccess: (res) => {
      if (!chief && !params?.proposal && !chat) clearProfileDraft();
      onDone?.(createdDotId(res.result));
    },
  });
  const update = useCommand(
    (body: NonNullable<ReturnType<typeof dotUpdateBody>>) => commands.dotUpdate(dot?.id ?? "", body),
    {
      invalidate: () => (dot ? [qk.dots(), qk.dot(dot.id)] : []),
      onSuccess: (_res, submitted) => {
        if (submitted.responsibility) {
          const next = { ...submitted.responsibility, version: submitted.responsibility.version + 1 };
          setForm((f) => ({ ...f, responsibility: next }));
        }
        setSavedAt(Date.now());
        setConfirmBrain(false);
        onDone?.(dot?.id ?? null);
      },
    },
  );
  const issues = dotFormIssues(form, defaultPatrol, dot);
  if (chief && existingChief) issues.push({ field: null, text: "已经有总 Dot 了" });
  if (form.brainKind !== "api" && form.runtimeId) {
    // 选着的条目后来用不了了（停用、登录过期、核对不过）：服务端会拒绝，这里先说
    const o = brainRuntimeOptions(runtimes.data?.items, form.brainKind, form.readOnlyCommandsAck).find((x) => x.id === form.runtimeId);
    const unchanged = dot && !brainChanged(dot, form);
    if (o?.reason && !unchanged) issues.push({ field: "runtimeId", text: brainText.runtimeProblem(o.name, o.reason) });
  }
  const problems = issues.map((x) => x.text);
  const attempt = useSubmitAttempt(issues);
  const changes = dot ? dotUpdateBody(dot, form) : null;
  const providers = [...new Set([...(settings.data?.providers ?? []).map((p) => p.provider), ...KNOWN_PROVIDERS])];
  const configured = settings.data?.providers.find((p) => p.provider === form.provider.trim());
  const proposalReason = proposal.request ? dotProposalOf(proposal.request).reason : "";

  const submit = (el: HTMLFormElement) => {
    if (dot) {
      if (!problems.length && changes) {
        // 改了大脑：下一次空闲时新开会话、生成摘要接上（m5-spec 2.1），先问一句；只改窗口覆盖、退路的勾选不接替，不问
        if (brainNeedsHandover(dot, form)) setConfirmBrain(true);
        else update.mutate(changes);
      }
    } else if (attempt.check(el) && !create.isPending) create.mutate();
  };

  if (chiefMode && existingChief) {
    return (
      <div className="notice">
        已经有总 Dot 了：<a href={links.dot(existingChief.id)}>{existingChief.name}</a>。总 Dot 只能有一个。
      </div>
    );
  }

  return (
    <form
      className="form set-form dot-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit(e.currentTarget);
      }}
    >
      {chief && !dot && <ChiefNotes dailyCostUsd={settings.data?.runaway.dailyCostUsd} />}
      {chat && <p className="set-note">请核对名字和职责，选择大脑、项目与权限。提交后才会创建 Dot。</p>}
      {!dot && !chief && !params?.proposal && !chat && <TemplatePicker form={form} change={updateForm} />}
      {!dot && form.responsibility.template === "computer" && !chief && (
        <div className="notice info">电脑任务须另行开启，建议选择只读上限。{form.brainKind === "codex" ? "已选用 Codex 大脑，模型留空沿用现有默认设置；你仍可改选，提交后才会创建 Dot。" : "配置大脑后提交，才会创建 Dot。"}</div>
      )}
      {proposal.state === "applied" && (
        <div className="notice info">
          按总 Dot 的建议预填好了名字、职责和项目，模型和密钥由你选。提交后这条建议就算处理完了，平台会告诉总 Dot。
          {proposalReason && <div className="msg-text">它的理由：{proposalReason}</div>}
        </div>
      )}
      {proposal.state === "gone" && <div className="notice">这条建议已经处理过或者不在了，下面是空白的新建表单。</div>}
      <Section title="基本信息">
        <FormRows>
          {dot && (
            <FieldRow label="身份" hint="建好后不能改">
              <span className="dot-form-value">{dotRole[form.role]}</span>
            </FieldRow>
          )}
          <TextRow
            label="名字"
            hint={`最多 ${DOT_NAME_MAX_CHARS} 字，不能有换行或控制字符（名字会写进每个 Dot 的系统提示词）`}
            value={form.name}
            maxLength={DOT_NAME_MAX_CHARS}
            onChange={(v) => set("name", v)}
            required
            error={attempt.errorOf("name")}
          />
          <TextAreaRow
            label="职责说明"
            hint="写进系统提示词：这个 Dot 负责什么、怎么做事。"
            rows={4}
            value={form.charter}
            onChange={(v) => set("charter", v)}
          />
          {!chief && <ResponsibilityFields form={form} change={(v) => set("responsibility", v)}
            projectName={(id) => (projects.data?.items.find((p) => p.id === id)?.name ?? "未登记") + " · " + id}
            machineName={(id) => onMachineOf(machineNames, id) + " · " + id} />}
        </FormRows>
      </Section>
      <BrainSection
        form={form}
        update={updateForm}
        runtimes={runtimes.data?.items}
        errorOf={attempt.errorOf}
        originalAck={dotReadOnlyAck(dot)}
      />
      {apiBrain && (
        <Section title="模型">
          <FormRows>
            <TextRow
              label="供应商"
              hint={configured ? `使用设置里"${configured.label}"的地址和密钥，下面不填即可。` : undefined}
              mono
              list="od-providers"
              value={form.provider}
              onChange={(v) => set("provider", v)}
              error={attempt.errorOf("provider")}
            >
              <datalist id="od-providers">
                {providers.map((p) => (
                  <option key={p} value={p} />
                ))}
              </datalist>
            </TextRow>
            <TextRow
              label="模型编号"
              mono
              value={form.modelId}
              onChange={(v) => set("modelId", v)}
              placeholder="比如 claude-sonnet-4-5"
              error={attempt.errorOf("modelId")}
            />
            <NumberRow
              label="上下文窗口"
              ariaLabel="上下文窗口（token）"
              hint="为空用模型目录里的值"
              unit="token"
              value={form.contextWindow}
              min={1}
              step={1}
              onChange={(v) => set("contextWindow", v)}
              error={attempt.errorOf("contextWindow")}
            />
            <TextRow label="推理强度" hint="可选，比如 high" value={form.reasoning} onChange={(v) => set("reasoning", v)} />
            <TextRow label="接口地址" hint="可选，自定义 OpenAI 兼容接口" mono value={form.baseUrl} onChange={(v) => set("baseUrl", v)} />
            <TextRow label="密钥名" hint="可选，设置里保存的密钥的名字" mono value={form.apiKeySecret} onChange={(v) => set("apiKeySecret", v)} />
          </FormRows>
        </Section>
      )}
      <Section title="工作方法与 Skills" desc="聊天默认简短；完整设计、证据与咨询内容放在任务单文档中。Skill 不改变 Dot 的工具权限。">
        <FormRows>
          {selectableDotSkills(skills.data?.items ?? [], form.role).map((s) => (
            <PickRow key={s.skillId} label={`${s.title} · ${s.version}`} hint={s.description} checked={form.skillIds.includes(s.skillId)} onChange={(on) => set("skillIds", on ? [...form.skillIds, s.skillId] : form.skillIds.filter((id) => id !== s.skillId))} />
          ))}
          {skills.isPending && <div className="set-row"><span className="muted">正在读取可用工作方法…</span></div>}
          {skills.data && form.skillIds.filter((id) => !skills.data.items.some((s) => s.skillId === id && s.enabled && s.roles.includes(form.role))).map((id) => (
            <PickRow key={id} label={id} hint="已选择的方法当前停用或不适用于此身份；可取消选择" checked onChange={() => set("skillIds", form.skillIds.filter((v) => v !== id))} />
          ))}
          {!skills.isPending && !skills.data?.items.length && <div className="set-row"><span className="muted">还没有可选方法，可先到 Skills 设置导入或启用。</span></div>}
          {!chief && <SwitchRow label="设计与实现分工先申请" hint="只对新项目任务生效：允许的单模型任务照常执行；采用设计—实现协作或更换已绑定执行者时，先向你申请具体模型、权限与次数。已有任务保留原策略。" checked={form.workflowPolicy === "ask_before_design_build"} onChange={(on) => set("workflowPolicy", on ? "ask_before_design_build" : "off")} />}
        </FormRows>
        <p className="set-note">版本与来源见 <a href={links.settings("skills")}>Skills</a>，模型偏好与证据见 <a href={links.settings("models")}>模型资料</a>。旧会话需新开会话接替后使用新工具；运行中的工作流保留已批准版本。</p>
        <ErrorBox error={skills.error} />
      </Section>
      {!chief && (
        <Section title="电脑任务">
          <FormRows>
            <SwitchRow label="允许电脑任务" hint="允许派发不绑定项目的 Agent，仍受下面的权限上限约束。旧会话需新开会话接替后才能使用电脑任务。" checked={form.allowHostAgents} onChange={(v) => set("allowHostAgents", v)} />
            {/* 里程碑 7（m7-spec 11.1、13.2）：能在哪几台服务器上派电脑任务，只能在网页上改 */}
            {(form.allowHostAgents || form.hostMachineIds.length > 0) && (
              <HostMachinePicks editing={!!dot} selected={form.hostMachineIds} onChange={(ids) => set("hostMachineIds", ids)} />
            )}
          </FormRows>
        </Section>
      )}
      {!chief && (
        <Section title="绑定的项目">
          <FormRows>
            {projects.data?.items.length ? (
              projects.data.items.map((p) => (
                <PickRow
                  key={p.id}
                  label={p.name}
                  hint={p.machineId ? `${onMachineOf(machineNames, p.machineId)} · ${p.rootPath}` : p.rootPath}
                  monoHint
                  checked={form.projectIds.includes(p.id)}
                  onChange={(on) => set("projectIds", on ? [...form.projectIds, p.id] : form.projectIds.filter((x) => x !== p.id))}
                />
              ))
            ) : (
              <div className="set-row">
                <span className="muted">还没有项目。开启电脑任务后无需绑定项目；项目任务可稍后在设置里登记。</span>
              </div>
            )}
          </FormRows>
        </Section>
      )}
      {!chief && (
        <Section title="权限上限" desc={'Dot 派的 Agent 不能超过这个上限。派"完全访问"或联网的 Agent 时，仍然要你在收件箱里批准。'}>
          <FormRows>
            <div role="radiogroup" aria-label="权限上限" className="set-radios">
              {PRESETS.map((p) => (
                <PickRow
                  key={p}
                  type="radio"
                  name="ceiling"
                  label={presetLabel[p]}
                  hint={presetMeaning[p]}
                  checked={form.permissionCeiling === p}
                  onChange={() => set("permissionCeiling", p)}
                />
              ))}
            </div>
          </FormRows>
        </Section>
      )}
      {!chief && (
        <Section title="巡检">
          <div className="set-stack">
            <FormRows>
              <NumberRow
                label="巡检间隔"
                ariaLabel="巡检间隔（分钟）"
                hint={`有 Agent 在跑时，每隔这么久让 Dot 看一眼进展。为空用设置里的默认值（${defaultPatrol} 分钟），最小 ${PATROL_MIN_INTERVAL_MIN} 分钟`}
                unit="分钟"
                value={form.patrolIntervalMin}
                min={PATROL_MIN_INTERVAL_MIN}
                step={1}
                placeholder={String(defaultPatrol)}
                onChange={(v) => set("patrolIntervalMin", v)}
                error={attempt.errorOf("patrolIntervalMin") ? true : undefined}
              />
            </FormRows>
            {patrolCheck && <div className={`notice${patrolCheck.level === "error" ? " danger" : ""}`}>{patrolCheck.text}</div>}
          </div>
        </Section>
      )}
      <Section
        title="花费上限"
        desc="计入它自己的对话、它的信息搜集和它派出的有计量的 Agent；走订阅额度、登录方式不明、单价未知的不计入。到了暂停这个 Dot 并通知你，可以在 Dot 详情里“今天放行”“本月放行”。Dot 自己改不了。"
      >
        <FormRows>
          <CapRow period="daily" value={form.dailyCap} onChange={(v) => set("dailyCap", v)} inherit={inheritLabel(settings.data, "daily")} error={attempt.errorOf("dailyCap") ?? (dot ? capError(issues, "dailyCap") : undefined)} />
          <CapRow period="monthly" value={form.monthlyCap} onChange={(v) => set("monthlyCap", v)} inherit={inheritLabel(settings.data, "monthly")} error={attempt.errorOf("monthlyCap") ?? (dot ? capError(issues, "monthlyCap") : undefined)} />
        </FormRows>
        <p className="set-note">
          默认值和平台总的上限在 <a href={links.settings("budget")}>预算</a> 里设。
        </p>
      </Section>
      <Section title="编排指引">
        <FormRows>
          <TextAreaRow
            label="编排指引"
            hint={chief ? "为空用设置里总 Dot 的默认编排指引（再为空用内置的）。" : "为空用平台默认的编排指引。"}
            rows={4}
            value={form.orchestrationGuide}
            onChange={(v) => set("orchestrationGuide", v)}
          />
        </FormRows>
      </Section>
      {dot && (
        <ConfirmDialog
          open={confirmBrain}
          title={brainText.confirmTitle}
          confirmLabel={brainText.confirmOk}
          confirmVariant="primary"
          pending={update.isPending}
          error={update.error}
          onConfirm={() => changes && update.mutate(changes)}
          onCancel={() => setConfirmBrain(false)}
        >
          <p>{brainText.confirm}</p>
          <p className="muted">{brainText.confirmDetail}</p>
        </ConfirmDialog>
      )}
      {dot ? (
        <SaveFooter
          dirty={!!changes}
          changes={changes ? Object.keys(changes).length : 0}
          problems={problems}
          pending={update.isPending}
          saved={savedAt !== null && !changes}
          error={update.error}
          onReset={() => {
            setSavedAt(null);
            setForm(formFromDot(dot));
          }}
        />
      ) : (
        <CreateFooter
          submitLabel={chief ? "新建总 Dot" : "新建 Dot"}
          pending={create.isPending}
          cancelHref={chat?.returnTo ?? links.dots()}
          note={attempt.note}
          error={create.error}
        />
      )}
    </form>
  );
}
