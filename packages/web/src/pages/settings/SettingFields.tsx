// SPDX-License-Identifier: GPL-3.0-or-later
// 设置各分区共用的部件：按字段说明画一行（名字和说明在左，框在右）、按组画成一块、只保存这一分区管的顶层段、底部的保存条。
// 新建 Dot、新建 Agent 两个表单也用这里的：点了提交才标出没填好的地方（useSubmitAttempt），底部一样的主按钮和取消（CreateFooter）。
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { Settings, WindowsSandboxMode } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useSettings } from "../../api/queries.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { FormRows, NumberRow, SelectRow, TextRow } from "../../components/fields.tsx";
import { Icon } from "../../components/icons.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { t, windowsSandboxMode } from "../../i18n/zh.ts";
import { changedPaths, describeChange, fieldDisplay, getPath, pickPatch, setPath } from "./settingsForm.ts";
import type { SettingField, SettingGroup } from "./settingsForm.ts";

const SANDBOX_OPTIONS = (Object.keys(windowsSandboxMode) as WindowsSandboxMode[]).map((v) => ({ value: v, label: windowsSandboxMode[v] }));

export function FieldInput({ f, form, setForm }: { f: SettingField; form: Settings; setForm: (s: Settings) => void }) {
  const v = getPath(form, f.path);
  const set = (next: unknown) => setForm(setPath(form, f.path, next));
  const d = fieldDisplay(f);
  switch (f.kind) {
    case "int":
    case "number":
    case "nullableNumber":
      return (
        <NumberRow
          label={d.title}
          ariaLabel={f.label}
          hint={f.hint}
          unit={d.unit}
          prefix={d.prefix}
          fractionDigits={d.prefix === "$" ? 2 : undefined}
          value={typeof v === "number" ? v : null}
          min={f.min}
          max={f.max}
          step={f.kind === "int" ? 1 : (f.step ?? "any")}
          onChange={(n) => set(n === null ? (f.kind === "nullableNumber" ? null : Number.NaN) : n)}
        />
      );
    case "string":
    case "nullableString":
      return (
        <TextRow
          label={d.title}
          hint={f.hint}
          value={typeof v === "string" ? v : ""}
          onChange={(s) => set(f.kind === "nullableString" && !s.trim() ? null : s)}
        />
      );
    case "windowsSandbox":
      return <SelectRow label={d.title} hint={f.hint} value={(v as WindowsSandboxMode) ?? "auto"} options={SANDBOX_OPTIONS} onChange={set} />;
  }
}

/** 每组一块：15px 粗体的组名、一行说明、成组的行。 */
export function GroupSections({ groups, form, setForm }: { groups: readonly SettingGroup[]; form: Settings; setForm: (s: Settings) => void }) {
  return (
    <>
      {groups.map((g) => (
        <Section key={g.title} title={g.title} desc={g.hint}>
          <FormRows>
            {g.fields.map((f) => (
              <FieldInput key={f.path} f={f} form={form} setForm={setForm} />
            ))}
          </FormRows>
        </Section>
      ))}
    </>
  );
}

/**
 * 一个设置分区的表单状态：服务端的设置变了（包括别处改的），没有未保存的改动时跟着更新；
 * 保存时只带 keys 里改过的顶层段。changed 是改过的字段（数“有几项改动”用）。
 */
export function useSettingsSection(keys: readonly (keyof Settings)[]) {
  const settings = useSettings();
  // 缓存里已经有设置时直接用它起步，不闪一下"加载中"。
  const [form, setFormRaw] = useState<Settings | null>(() => settings.data ?? null);
  // 表单起步时的那份服务端设置：有没有改过要和它比。拿新来的设置比，表单会像是“改过”，就再也跟不上服务端了
  // （打开页面后服务端的设置又变了一次时，保存条会凭空出现，点保存还会把刚变的值改回去）。
  const [base, setBase] = useState<Settings | null>(() => settings.data ?? null);
  const [saved, setSaved] = useState(false);
  const server = settings.data;
  const patch = form && server ? pickPatch(server, form, keys) : {};
  const dirty = Object.keys(patch).length > 0;
  const changed = form && server && dirty ? keys.flatMap((k) => changedPaths(server[k], form[k], String(k))) : [];
  const follow = (s: Settings) => {
    setFormRaw(s);
    setBase(s);
  };
  useEffect(() => {
    if (!server) return;
    const untouched = !form || !base || Object.keys(pickPatch(base, form, keys)).length === 0;
    if (untouched || !dirty) follow(server);
    // 只在服务端的设置变化时同步；dirty 跟着 form 变，放进依赖会把刚改的值冲掉。
  }, [server]);
  const save = useCommand((p: Partial<Settings>) => commands.settingsUpdate(p), {
    invalidate: () => [qk.settings()],
    onSuccess: () => setSaved(true),
  });
  const setForm = (s: Settings) => {
    setSaved(false);
    setFormRaw(s);
  };
  return { settings, server, form, setForm, patch, dirty, changed, save, saved, reset: () => server && follow(server) };
}

/**
 * 底部的保存条（样稿 settings.html 的 .savebar）：有改动、有问题、刚保存过、保存出错时才出现。
 * 放在表单里面（提交键在表单里，回车照常提交）；它是绝对定位的，贴在主栏底部、和 960 栏对齐，不跟着内容滚动。
 * 左边一句话（改了几项、还要改什么、已保存），右边“还原”和“保存”。
 */
export function SaveFooter({
  dirty,
  changes,
  detail,
  problems = [],
  pending,
  saved,
  error,
  onReset,
  saveLabel = t.common.save,
}: {
  dirty: boolean;
  /** 改了几项（不知道时按 1 算）。 */
  changes?: number;
  /** 只改了一项时，写清楚改了什么。 */
  detail?: string | null;
  problems?: readonly string[];
  pending: boolean;
  saved: boolean;
  error: unknown;
  onReset: () => void;
  saveLabel?: ReactNode;
}) {
  const show = dirty || problems.length > 0 || (saved && !dirty) || !!error;
  if (!show) return null;
  let msg: ReactNode;
  if (problems.length > 0) {
    msg = (
      <>
        <i className="st st-err" aria-hidden="true" />
        <span>
          {t.settings.problems}：{problems.join("；")}
        </span>
      </>
    );
  } else if (dirty) {
    msg = (
      <>
        <i className="st st-wait" aria-hidden="true" />
        <span>
          {t.settings.unsaved(Math.max(changes ?? 1, 1))}
          {detail ? `：${detail}` : ""}
        </span>
      </>
    );
  } else if (saved) {
    msg = (
      <>
        <Icon name="check" size="sm" />
        <span>{t.common.saved}</span>
      </>
    );
  }
  return (
    <div className="savebar set-savebar">
      {!!error && (
        <div className="set-savebar-err">
          <ErrorBox error={error} />
        </div>
      )}
      <div className="savebar-in">
        <span className="msg" role="status">
          {msg}
        </span>
        {dirty && (
          <Button onClick={onReset} disabled={pending}>
            {t.settings.revert}
          </Button>
        )}
        {(dirty || problems.length > 0) && (
          <Button variant="primary" type="submit" disabled={pending || problems.length > 0 || !dirty}>
            {pending ? t.common.saving : saveLabel}
          </Button>
        )}
      </div>
    </div>
  );
}

/** 用 useSettingsSection 的分区的保存条。groups 用来在只改了一项时写出改了什么。 */
export function SaveBar({
  section,
  problems,
  groups = [],
}: {
  section: Pick<ReturnType<typeof useSettingsSection>, "save" | "dirty" | "saved" | "reset" | "changed" | "server" | "form">;
  problems: readonly string[];
  groups?: readonly SettingGroup[];
}) {
  const { server, form, changed } = section;
  const detail = server && form ? describeChange(changed, server, form, groups) : null;
  return (
    <SaveFooter
      dirty={section.dirty}
      changes={changed.length}
      detail={detail}
      problems={problems}
      pending={section.save.isPending}
      saved={section.saved}
      error={section.save.error}
      onReset={() => section.reset()}
    />
  );
}

// ---------- 新建表单（新建 Dot、新建 Agent）----------

/** 表单里一处没填好的：field 是哪个字段（标在它下面），null 表示不归哪个字段（写在提交按钮旁边）。 */
export interface FormIssue {
  field: string | null;
  text: string;
}

/**
 * 新建表单的提交：第一次点提交之前不显示没填好的地方；点了以后（tried）逐项标在字段下面，焦点挪到第一个没填好的框上。
 * 提交按钮不因为没填好而变灰：点了才知道缺什么。
 */
export function useSubmitAttempt(issues: readonly FormIssue[]) {
  const [tried, setTried] = useState(false);
  /** 这个字段没填好的说明（还没点过提交时是 undefined）。 */
  const errorOf = (field: string): string | undefined => (tried ? issues.find((x) => x.field === field)?.text : undefined);
  /** 提交按钮旁边的那一行：不归哪个字段的问题照写，归字段的数一下有几处。 */
  let note: string | null = null;
  if (tried && issues.length) {
    const loose = issues.filter((x) => x.field === null).map((x) => x.text);
    const fields = issues.length - loose.length;
    note = [...loose, ...(fields ? [t.settings.fixAbove(fields)] : [])].join("；");
  }
  /** 提交时调：有问题就标出来、返回 false。 */
  const check = (form: HTMLFormElement): boolean => {
    if (!issues.length) return true;
    setTried(true);
    requestAnimationFrame(() => form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
    return false;
  };
  return { tried, errorOf, note, check };
}

/** 新建表单的底部：主按钮、取消，旁边一行弱化的说明（点过提交、还有没填好的时候）；服务端回的错误在按钮上面。 */
export function CreateFooter({
  submitLabel,
  pendingLabel = t.common.saving,
  pending,
  cancelHref,
  note,
  error,
}: {
  submitLabel: ReactNode;
  pendingLabel?: ReactNode;
  pending: boolean;
  cancelHref: string;
  note?: string | null;
  error: unknown;
}) {
  return (
    <div className="set-form-foot">
      <ErrorBox error={error} />
      <div className="actions-row">
        <Button variant="primary" type="submit" disabled={pending}>
          {pending ? pendingLabel : submitLabel}
        </Button>
        <ButtonLink href={cancelHref}>{t.common.cancel}</ButtonLink>
        <span className="set-form-note" role="status">
          {note}
        </span>
      </div>
    </div>
  );
}
