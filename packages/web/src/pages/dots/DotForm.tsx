// SPDX-License-Identifier: GPL-3.0-or-later
// 新建和修改 Dot：名字、职责说明、模型、绑定的项目、权限上限、编排指引（m1-spec 8）。
// 里程碑 2：新建总 Dot（只能有一个，提示可以设日花费上限，m2-spec 第 12 节第 31 题）、照总 Dot 的建议预填（3.2）、
// 专业 Dot 的巡检间隔（最小 5 分钟，超过缓存有效期当场提示，5.2）。
// 样子和设置页一样：分几块，每块是成组的行（名字和说明在左，框在右；长文字上下排）。
// 新建时表单最后是主按钮和取消（和新建 Agent 一样，pages/settings/SettingFields.tsx 的 CreateFooter），点了提交才把没填好的标在字段下面；
// 修改时（设置 → Dot）有改动才在底部出现保存条（改了几项、还原、保存）。
import { useEffect, useState } from "react";
import type { AgentPreset, Dot } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDots, useProjects, useRequests, useSettings } from "../../api/queries.ts";
import { FieldRow, FormRows, NumberRow, PickRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { DOT_NAME_MAX_CHARS } from "../../lib/dotName.ts";
import { PATROL_MIN_INTERVAL_MIN, patrolIntervalCheck } from "../../lib/patrol.ts";
import { dotProposalOf } from "../../lib/requests.ts";
import { links } from "../../lib/router.ts";
import type { DotCreateParams } from "../../lib/router.ts";
import { dotRole, preset as presetLabel, presetMeaning } from "../../i18n/zh.ts";
import { CreateFooter, SaveFooter, useSubmitAttempt } from "../settings/SettingFields.tsx";
import {
  EMPTY_CHIEF_FORM,
  EMPTY_DOT_FORM,
  dotCreateBody,
  dotFormIssues,
  dotUpdateBody,
  formFromDot,
  formFromProposal,
} from "./dotForm.ts";
import type { DotFormState } from "./dotForm.ts";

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
        <a href={links.settings("general")}>设置的"通用"</a>
        里设一个每天的上限，到了就暂停那个 Dot 并通知你。
      </div>
    </div>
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
}: {
  dot?: Dot;
  onDone?: (dotId: string | null) => void;
  create?: DotCreateParams;
}) {
  const chiefMode = !dot && params?.role === "chief";
  const [form, setForm] = useState<DotFormState>(() => (dot ? formFromDot(dot) : chiefMode ? EMPTY_CHIEF_FORM : EMPTY_DOT_FORM));
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const projects = useProjects();
  const settings = useSettings();
  const dots = useDots();
  const set = <K extends keyof DotFormState>(k: K, v: DotFormState[K]) => {
    setSavedAt(null);
    setForm((f) => ({ ...f, [k]: v }));
  };
  const proposal = useProposalPrefill(dot || chiefMode ? undefined : params?.proposal, setForm);
  const chief = form.role === "chief";
  const existingChief = dot ? null : (dots.data?.items.find((d) => d.role === "chief") ?? null);
  const defaultPatrol = settings.data?.patrol?.intervalMin ?? 15;
  const patrolCheck = chief ? null : patrolIntervalCheck(form.patrolIntervalMin, defaultPatrol, { provider: form.provider.trim() || "?" });

  const create = useCommand(() => commands.dotCreate(dotCreateBody(form)), {
    invalidate: () => [qk.dots(), qk.requests({ status: "pending" })],
    onSuccess: (res) => onDone?.(createdDotId(res.result)),
  });
  const update = useCommand(
    (body: NonNullable<ReturnType<typeof dotUpdateBody>>) => commands.dotUpdate(dot?.id ?? "", body),
    {
      invalidate: () => (dot ? [qk.dots(), qk.dot(dot.id)] : []),
      onSuccess: () => {
        setSavedAt(Date.now());
        onDone?.(dot?.id ?? null);
      },
    },
  );
  const issues = dotFormIssues(form, defaultPatrol, dot);
  if (chief && existingChief) issues.push({ field: null, text: "已经有总 Dot 了" });
  const problems = issues.map((x) => x.text);
  const attempt = useSubmitAttempt(issues);
  const changes = dot ? dotUpdateBody(dot, form) : null;
  const providers = [...new Set([...(settings.data?.providers ?? []).map((p) => p.provider), ...KNOWN_PROVIDERS])];
  const configured = settings.data?.providers.find((p) => p.provider === form.provider.trim());
  const proposalReason = proposal.request ? dotProposalOf(proposal.request).reason : "";

  const submit = (el: HTMLFormElement) => {
    if (dot) {
      if (!problems.length && changes) update.mutate(changes);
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
        </FormRows>
      </Section>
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
      {!chief && (
        <Section title="绑定的项目">
          <FormRows>
            {projects.data?.items.length ? (
              projects.data.items.map((p) => (
                <PickRow
                  key={p.id}
                  label={p.name}
                  hint={p.rootPath}
                  monoHint
                  checked={form.projectIds.includes(p.id)}
                  onChange={(on) => set("projectIds", on ? [...form.projectIds, p.id] : form.projectIds.filter((x) => x !== p.id))}
                />
              ))
            ) : (
              <div className="set-row">
                <span className="muted">还没有项目，可以先在设置里登记。</span>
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
          cancelHref={links.dots()}
          note={attempt.note}
          error={create.error}
        />
      )}
    </form>
  );
}
