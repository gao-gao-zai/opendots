// SPDX-License-Identifier: GPL-3.0-or-later
// 新建和修改 Dot：名字、职责说明、模型、绑定的项目、权限上限、编排指引（m1-spec 8）。
import { useState } from "react";
import type { AgentPreset, Dot } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useProjects, useSettings } from "../../api/queries.ts";
import { CheckField, NumberField, TextArea, TextField } from "../../components/fields.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { preset as presetLabel, presetMeaning, t } from "../../i18n/zh.ts";
import { EMPTY_DOT_FORM, dotCreateBody, dotFormProblems, dotUpdateBody, formFromDot } from "./dotForm.ts";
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

export function DotForm({ dot, onDone }: { dot?: Dot; onDone?: (dotId: string | null) => void }) {
  const [form, setForm] = useState<DotFormState>(() => (dot ? formFromDot(dot) : EMPTY_DOT_FORM));
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const projects = useProjects();
  const settings = useSettings();
  const set = <K extends keyof DotFormState>(k: K, v: DotFormState[K]) => {
    setSavedAt(null);
    setForm((f) => ({ ...f, [k]: v }));
  };

  const create = useCommand(() => commands.dotCreate(dotCreateBody(form)), {
    invalidate: () => [qk.dots()],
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
  const mutation = dot ? update : create;
  const problems = dotFormProblems(form);
  const changes = dot ? dotUpdateBody(dot, form) : null;
  const providers = [...new Set([...(settings.data?.providers ?? []).map((p) => p.provider), ...KNOWN_PROVIDERS])];
  const configured = settings.data?.providers.find((p) => p.provider === form.provider.trim());

  const submit = () => {
    if (problems.length) return;
    if (dot) {
      if (changes) update.mutate(changes);
    } else create.mutate();
  };

  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <TextField label="名字" value={form.name} onChange={(v) => set("name", v)} required />
      <TextArea
        label="职责说明"
        hint="写进系统提示词：这个 Dot 负责什么、怎么做事。"
        rows={4}
        value={form.charter}
        onChange={(v) => set("charter", v)}
      />
      <fieldset>
        <legend>模型</legend>
        <div className="form">
          <div className="form-row">
            <label className="field">
              <span>供应商</span>
              <input list="od-providers" value={form.provider} onChange={(e) => set("provider", e.target.value)} />
              <datalist id="od-providers">
                {providers.map((p) => (
                  <option key={p} value={p} />
                ))}
              </datalist>
              {configured && <small>使用设置里"{configured.label}"的地址和密钥，下面不填即可。</small>}
            </label>
            <TextField label="模型编号" value={form.modelId} onChange={(v) => set("modelId", v)} placeholder="比如 claude-sonnet-4-5" />
            <NumberField
              label="上下文窗口（token）"
              hint="为空用模型目录里的值"
              value={form.contextWindow}
              min={1}
              step={1}
              onChange={(v) => set("contextWindow", v)}
            />
          </div>
          <div className="form-row">
            <TextField label="推理强度" hint="可选，比如 high" value={form.reasoning} onChange={(v) => set("reasoning", v)} />
            <TextField label="接口地址" hint="可选，自定义 OpenAI 兼容接口" value={form.baseUrl} onChange={(v) => set("baseUrl", v)} />
            <TextField label="密钥名" hint="可选，设置里保存的密钥的名字" value={form.apiKeySecret} onChange={(v) => set("apiKeySecret", v)} />
          </div>
        </div>
      </fieldset>
      <fieldset>
        <legend>绑定的项目</legend>
        {projects.data?.items.length ? (
          <div className="choice">
            {projects.data.items.map((p) => (
              <CheckField
                key={p.id}
                label={p.name}
                hint={p.rootPath}
                checked={form.projectIds.includes(p.id)}
                onChange={(on) =>
                  set("projectIds", on ? [...form.projectIds, p.id] : form.projectIds.filter((x) => x !== p.id))
                }
              />
            ))}
          </div>
        ) : (
          <span className="muted">还没有项目，可以先在设置里登记。</span>
        )}
      </fieldset>
      <fieldset>
        <legend>权限上限</legend>
        <div className="choice" role="radiogroup">
          {PRESETS.map((p) => (
            <label key={p}>
              <input
                type="radio"
                name="ceiling"
                checked={form.permissionCeiling === p}
                onChange={() => set("permissionCeiling", p)}
              />
              <span>
                <strong>{presetLabel[p]}</strong>
                <br />
                <small className="muted">{presetMeaning[p]}</small>
              </span>
            </label>
          ))}
        </div>
        <small className="muted">Dot 派的 Agent 不能超过这个上限。派"完全访问"或联网的 Agent 时，仍然要你在收件箱里批准。</small>
      </fieldset>
      <TextArea
        label="编排指引"
        hint="为空用平台默认的编排指引。"
        rows={4}
        value={form.orchestrationGuide}
        onChange={(v) => set("orchestrationGuide", v)}
      />
      {problems.length > 0 && <div className="muted small">{problems.join("；")}</div>}
      <ErrorBox error={mutation.error} />
      <div className="actions-row">
        <button type="submit" className="primary" disabled={mutation.isPending || problems.length > 0 || (!!dot && !changes)}>
          {mutation.isPending ? t.common.saving : dot ? t.common.save : "新建 Dot"}
        </button>
        {dot && !changes && savedAt === null && <span className="muted small">没有改动</span>}
        {savedAt !== null && <span className="muted small">{t.common.saved}</span>}
      </div>
    </form>
  );
}
