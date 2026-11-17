// SPDX-License-Identifier: GPL-3.0-or-later
// 一条记忆（m3-spec 3.6、9.2）：全文、修改（类型、标题、描述、正文、来源）、删除、这一条的历史；以及新建。
// 修改、删除带打开时看到的版本（baseRev），别人先改过时服务端回 409，这里提示"已经被改过"。
import { useState } from "react";
import { MEMORY_DESCRIPTION_MAX, MEMORY_REASON_MAX, MEMORY_TITLE_MAX, type Memory, type MemoryOrigin, type MemoryType } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMemory, useSettings } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { SelectField, TextArea, TextField } from "../../components/fields.tsx";
import { ConfirmButton, ErrorBox, Loading, Time } from "../../components/ui.tsx";
import { label, memoryOrigin, memoryType, memoryTypeHint, t } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import { SaveError, SecretsHiddenNotice, WriteHistory } from "./MemoryBits.tsx";
import { emptyMemoryForm, memoryFormFrom, memoryFormProblem, memoryPatch, type MemoryFormState } from "./memory.ts";

const TYPE_OPTIONS = (Object.keys(memoryType) as MemoryType[]).map((v) => ({ value: v, label: `${memoryType[v]}：${memoryTypeHint[v]}` }));
const ORIGIN_OPTIONS = (Object.keys(memoryOrigin) as MemoryOrigin[]).map((v) => ({ value: v, label: memoryOrigin[v] }));
const DEFAULT_ENTRY_MAX = 8000;

function MemoryFields({ form, set, entryMax }: { form: MemoryFormState; set: (f: MemoryFormState) => void; entryMax: number }) {
  return (
    <>
      <div className="form-row">
        <SelectField label="类型" value={form.type} options={TYPE_OPTIONS} onChange={(type) => set({ ...form, type })} />
        <SelectField
          label="来源"
          hint="外部内容、Agent 和其他 Dot 说的，在索引里会标出来"
          value={form.origin}
          options={ORIGIN_OPTIONS}
          onChange={(origin) => set({ ...form, origin })}
        />
      </div>
      <TextField label="标题" hint={`一行，最多 ${MEMORY_TITLE_MAX} 字；同一个 Dot 里不能重名`} value={form.title} maxLength={MEMORY_TITLE_MAX} onChange={(title) => set({ ...form, title })} />
      <TextField
        label="描述"
        hint={`一行，最多 ${MEMORY_DESCRIPTION_MAX} 字。索引里只放标题和这一句，Dot 靠它判断要不要看全文`}
        value={form.description}
        maxLength={MEMORY_DESCRIPTION_MAX}
        onChange={(description) => set({ ...form, description })}
      />
      <TextArea
        label={`正文（${form.body.length} / ${entryMax} 字）`}
        hint="Markdown。不要写密码、令牌这类凭据：记忆会进 Dot 的系统提示词，疑似密钥会被隐去"
        rows={12}
        mono
        value={form.body}
        onChange={(body) => set({ ...form, body })}
      />
      <TextField
        label="理由（可以不填）"
        hint={`一行，最多 ${MEMORY_REASON_MAX} 字；会写进历史和 git 提交说明`}
        value={form.reason}
        maxLength={MEMORY_REASON_MAX}
        onChange={(reason) => set({ ...form, reason })}
      />
    </>
  );
}

export function NewMemoryForm({ dotId }: { dotId: string }) {
  const settings = useSettings();
  const entryMax = settings.data?.memory.entryMaxChars ?? DEFAULT_ENTRY_MAX;
  const [form, setForm] = useState<MemoryFormState>(emptyMemoryForm);
  const create = useCommand(
    (f: MemoryFormState) =>
      commands.memoryCreate(dotId, {
        type: f.type,
        title: f.title.trim(),
        description: f.description.trim(),
        body: f.body,
        origin: f.origin,
        originRef: null,
        reason: f.reason.trim(),
      }),
    {
      invalidate: () => [qk.memoriesOf(dotId)],
      onSuccess: (res) => {
        const id = (res.result as { memoryId?: unknown } | null)?.memoryId;
        if (typeof id === "string" && !(res.result as { secretsHidden?: number }).secretsHidden) navigate(links.memoryOf(dotId, id));
      },
    },
  );
  const problem = memoryFormProblem(form, entryMax);
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) create.mutate(form);
      }}
    >
      <div className="page-head">
        <h1>新建记忆</h1>
      </div>
      <p className="muted small" style={{ margin: 0 }}>
        你写的记忆标为"你写的"，Dot 会在下一批收到通知；记忆索引在下次压缩或新开会话时更新。
      </p>
      <MemoryFields form={form} set={setForm} entryMax={entryMax} />
      {problem && <div className="muted small">{problem}</div>}
      <ErrorBox error={create.error} />
      <SecretsHiddenNotice result={create.data?.result} />
      {create.isSuccess && (
        <div className="notice">
          已保存。{" "}
          {typeof (create.data.result as { memoryId?: unknown } | null)?.memoryId === "string" && (
            <a href={links.memoryOf(dotId, (create.data.result as { memoryId: string }).memoryId)}>打开这一条</a>
          )}
        </div>
      )}
      <div className="actions-row">
        <button type="submit" className="primary" disabled={!!problem || create.isPending}>
          {create.isPending ? t.common.saving : t.common.save}
        </button>
        <a href={links.memoryOf(dotId)}>{t.common.cancel}</a>
      </div>
    </form>
  );
}

function MemoryEditForm({ memory, onDone }: { memory: Memory; onDone: (result: unknown) => void }) {
  const { queryClient } = useServices();
  const settings = useSettings();
  const entryMax = settings.data?.memory.entryMaxChars ?? DEFAULT_ENTRY_MAX;
  const [form, setForm] = useState<MemoryFormState>(() => memoryFormFrom(memory));
  // 打开时看到的版本：保存时带上，别人先改过就 409（m3-spec 3.6）
  const [baseRev, setBaseRev] = useState(memory.rev);
  const save = useCommand(
    (f: MemoryFormState) => commands.memoryUpdate(memory.id, { baseRev, ...memoryPatch(memory, f), reason: f.reason.trim() }),
    { invalidate: () => [qk.memory(memory.id), qk.memoriesOf(memory.dotId)], onSuccess: (res) => onDone(res.result) },
  );
  const patch = memoryPatch(memory, form);
  const problem = memoryFormProblem(form, entryMax, memory) ?? (Object.keys(patch).length === 0 ? "什么都没改" : null);
  const reload = () => {
    // 重新加载：拿最新的内容和版本，你没保存的修改丢掉
    void queryClient.invalidateQueries({ queryKey: qk.memory(memory.id) }).then(() => {
      const latest = queryClient.getQueryData<{ memory: Memory }>(qk.memory(memory.id))?.memory;
      if (latest) {
        setForm(memoryFormFrom(latest));
        setBaseRev(latest.rev);
      }
      save.reset();
    });
  };
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) save.mutate(form);
      }}
    >
      <MemoryFields form={form} set={setForm} entryMax={entryMax} />
      {problem && <div className="muted small">{problem}</div>}
      <SaveError error={save.error} onReload={reload} historyHref={links.memoryOf(memory.dotId, memory.id, true)} />
      <div className="actions-row">
        <button type="submit" className="primary" disabled={!!problem || save.isPending}>
          {save.isPending ? t.common.saving : t.common.save}
        </button>
        <button type="button" onClick={() => onDone(null)}>
          {t.common.cancel}
        </button>
        <span className="muted small">按第 {baseRev} 版修改</span>
      </div>
    </form>
  );
}

export function MemoryDetailView({ dotId, memoryId, history, chiefId }: { dotId: string; memoryId: string; history: boolean; chiefId: string | null }) {
  const { queryClient } = useServices();
  const detail = useMemory(memoryId);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<unknown>(null);
  const remove = useCommand((rev: number) => commands.memoryDelete(memoryId, { baseRev: rev, reason: "" }), {
    invalidate: () => [qk.memory(memoryId), qk.memoriesOf(dotId)],
  });
  const reload = () => {
    remove.reset();
    void queryClient.invalidateQueries({ queryKey: qk.memory(memoryId) });
  };
  if (detail.isPending) return <Loading />;
  if (detail.error) return <ErrorBox error={detail.error} />;
  const { memory: m, usage } = detail.data;
  const deleted = m.status === "deleted";
  return (
    <>
      <div className="page-head">
        <h1 style={deleted ? { textDecoration: "line-through" } : undefined}>{m.title}</h1>
        <span className="tag">{label(memoryType, m.type)}</span>
        {deleted && <span className="tag danger">已删除</span>}
        <span className="muted small">第 {m.rev} 版</span>
      </div>
      <nav className="tabs">
        <a href={links.memoryOf(dotId, memoryId)} className={!history ? "active" : undefined}>
          全文
        </a>
        <a href={links.memoryOf(dotId, memoryId, true)} className={history ? "active" : undefined}>
          历史
        </a>
      </nav>
      {history ? (
        <WriteHistory filter={{ memoryId }} chiefId={chiefId} onReload={reload} />
      ) : editing ? (
        <MemoryEditForm
          memory={m}
          onDone={(result) => {
            setEditing(false);
            setSaved(result);
          }}
        />
      ) : (
        <>
          {deleted && (
            <div className="notice">这条记忆已经删除，Dot 看不到它了。要恢复，在"历史"里撤销那次删除。</div>
          )}
          <SecretsHiddenNotice result={saved} />
          <dl className="kv">
            <dt>描述</dt>
            <dd>{m.description}</dd>
            <dt>来源</dt>
            <dd>
              {label(memoryOrigin, m.origin)}
              {m.originRef ? `（${m.originRef}）` : ""}
            </dd>
            <dt>写的人</dt>
            <dd>
              {m.createdBy === "user" ? "你" : "Dot"} 建的，最后由{m.updatedBy === "user" ? "你" : " Dot "}在 <Time iso={m.updatedAt} /> 改过
            </dd>
            <dt>使用</dt>
            <dd>
              {usage ? (
                <>
                  读过 {usage.useCount} 次，最近一次 <Time iso={usage.lastUsedAt} />
                </>
              ) : (
                "还没被读过全文"
              )}
            </dd>
          </dl>
          <div className="msg-text card" style={{ padding: 12, margin: "12px 0" }}>
            {m.body}
          </div>
          {!deleted && (
            <div className="actions-row">
              <button type="button" className="primary" onClick={() => setEditing(true)}>
                {t.common.edit}
              </button>
              <ConfirmButton confirmText="确认删除" disabled={remove.isPending} onConfirm={() => remove.mutate(m.rev)}>
                {t.common.remove}
              </ConfirmButton>
            </div>
          )}
          <SaveError error={remove.error} onReload={reload} historyHref={links.memoryOf(dotId, memoryId, true)} />
        </>
      )}
    </>
  );
}
