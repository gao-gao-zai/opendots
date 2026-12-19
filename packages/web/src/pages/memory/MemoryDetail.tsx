// SPDX-License-Identifier: GPL-3.0-or-later
// 一条记忆（m3-spec 3.6、9.2）：全文、修改（类型、标题、描述、正文、来源）、删除、这一条的历史；以及新建。
// 修改、删除带打开时看到的版本（baseRev），别人先改过时服务端回 409，这里提示"已经被改过"。
// 都放在记忆页右边的抽屉里（components/Drawer.tsx 的 DrawerPanel）：列表留在左边，详情不占常驻列（设计样稿 v2）。
import { useState } from "react";
import { MEMORY_DESCRIPTION_MAX, MEMORY_REASON_MAX, MEMORY_TITLE_MAX, type Memory, type MemoryOrigin, type MemoryType } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMemory, useSettings } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { DrawerPanel } from "../../components/Drawer.tsx";
import { SelectField, TextArea, TextField } from "../../components/fields.tsx";
import { Menu } from "../../components/Menu.tsx";
import { Tag } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { When } from "../dots/When.tsx";
import { label, memoryOrigin, memoryType, memoryTypeHint, t } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import { SaveError, SecretsHiddenNotice, WriteHistory } from "./MemoryBits.tsx";
import { emptyMemoryForm, isConflict, memoryFormFrom, memoryFormProblem, memoryPatch, type MemoryFormState } from "./memory.ts";

const TYPE_OPTIONS = (Object.keys(memoryType) as MemoryType[]).map((v) => ({ value: v, label: `${memoryType[v]}：${memoryTypeHint[v]}` }));
const ORIGIN_OPTIONS = (Object.keys(memoryOrigin) as MemoryOrigin[]).map((v) => ({ value: v, label: memoryOrigin[v] }));
const DEFAULT_ENTRY_MAX = 8000;

function MemoryFields({ form, set, entryMax }: { form: MemoryFormState; set: (f: MemoryFormState) => void; entryMax: number }) {
  return (
    <>
      <SelectField label="类型" value={form.type} options={TYPE_OPTIONS} onChange={(type) => set({ ...form, type })} />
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
      <SelectField
        label="来源"
        hint="外部内容、Agent 和其他 Dot 说的，在索引里会标出来"
        value={form.origin}
        options={ORIGIN_OPTIONS}
        onChange={(origin) => set({ ...form, origin })}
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

/**
 * 新建一条记忆（在抽屉里）。dots 给了（不止一个）就在最上面让你选记到哪个 Dot：
 * 换 Dot 是换路由（#/memory/<dotId>/new），表单是同一个组件，已经写的不丢。
 */
export function NewMemoryForm({ dotId, dots, cancelHref }: { dotId: string; dots?: readonly { id: string; name: string }[]; cancelHref?: string }) {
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
  const createdId = (create.data?.result as { memoryId?: unknown } | null | undefined)?.memoryId;
  return (
    <form
      className="form mem-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) create.mutate(form);
      }}
    >
      <p className="mem-form-note">你写的记忆标为"你写的"，Dot 会在下一批收到通知；记忆索引在下次压缩或新开会话时更新。</p>
      {dots && dots.length > 1 && (
        <SelectField label="记到哪个 Dot" value={dotId} options={dots.map((d) => ({ value: d.id, label: d.name }))} onChange={(id) => navigate(links.newMemory(id))} />
      )}
      <MemoryFields form={form} set={setForm} entryMax={entryMax} />
      {problem && <div className="muted small">{problem}</div>}
      <ErrorBox error={create.error} />
      <SecretsHiddenNotice result={create.data?.result} />
      {create.isSuccess && (
        <div className="notice info">
          已保存。 {typeof createdId === "string" && <a href={links.memoryOf(dotId, createdId)}>打开这一条</a>}
        </div>
      )}
      <div className="actions-row">
        <Button variant="primary" type="submit" disabled={!!problem || create.isPending}>
          {create.isPending ? t.common.saving : t.common.save}
        </Button>
        <ButtonLink href={cancelHref ?? links.memoryOf(dotId)}>{t.common.cancel}</ButtonLink>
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
      className="form mem-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problem) save.mutate(form);
      }}
    >
      <MemoryFields form={form} set={setForm} entryMax={entryMax} />
      {problem && <div className="muted small">{problem}</div>}
      <SaveError error={save.error} onReload={reload} historyHref={links.memoryOf(memory.dotId, memory.id, true)} />
      <div className="actions-row">
        <Button variant="primary" type="submit" disabled={!!problem || save.isPending}>
          {save.isPending ? t.common.saving : t.common.save}
        </Button>
        <Button onClick={() => onDone(null)}>{t.common.cancel}</Button>
        <span className="muted small push">按第 {baseRev} 版修改</span>
      </div>
    </form>
  );
}

/**
 * 删除一条记忆的确认框（列表行的“…”菜单、抽屉顶上的“…”菜单都用它）。memory 为 null 时关着。
 * 带打开时看到的版本；别人先改过（409）时框里提示“已经被改过”，“重新加载”拉最新的并关上框，再删一次就按新版本。
 */
export function DeleteMemoryDialog({ memory, archived, onClose }: { memory: Pick<Memory, "id" | "dotId" | "rev" | "title"> | null; archived: boolean; onClose: () => void }) {
  const { queryClient } = useServices();
  const remove = useCommand((m: Pick<Memory, "id" | "dotId" | "rev">) => commands.memoryDelete(m.id, { baseRev: m.rev, reason: "" }), {
    invalidate: (m) => [qk.memory(m.id), qk.memoriesOf(m.dotId)],
    onSuccess: () => onClose(),
  });
  const close = () => {
    remove.reset();
    onClose();
  };
  const reload = () => {
    if (memory) {
      void queryClient.invalidateQueries({ queryKey: qk.memory(memory.id) });
      void queryClient.invalidateQueries({ queryKey: qk.memoriesOf(memory.dotId) });
    }
    close();
  };
  const conflict = isConflict(remove.error);
  // 要问的时候才挂上，不留一个关着的框
  if (!memory) return null;
  return (
    <ConfirmDialog
      open
      title="删除这条记忆？"
      confirmLabel={t.common.remove}
      pending={remove.isPending}
      error={conflict ? null : remove.error}
      onCancel={close}
      onConfirm={() => remove.mutate(memory)}
    >
      <p>「{memory.title}」{archived ? "删除后仍保留写入历史。Dot 已归档，无法撤销此次删除。要清理历史中的敏感内容，请使用设置中的“清除泄露”。" : "删除后 Dot 就看不到它了。要恢复，在“历史”里撤销那次删除。"}</p>
      {conflict && <SaveError error={remove.error} onReload={reload} historyHref={links.memoryOf(memory.dotId, memory.id, true)} />}
    </ConfirmDialog>
  );
}

/**
 * 抽屉里的一条记忆：标题、类型、版本；“全文 / 历史”两个标签；全文里是描述、来源、写的人、使用和正文。
 * “修改”在底部，删除收在顶上的“…”菜单里（先确认）。editing 由记忆页管：列表行“…”菜单里的“修改”也打开这里的表单。
 */
export function MemoryDetailView({
  dotId,
  memoryId,
  history,
  chiefId,
  dotName,
  archived,
  editing,
  onEditingChange,
}: {
  dotId: string;
  memoryId: string;
  history: boolean;
  chiefId: string | null;
  /** 抽屉标题：这条记忆属于哪个 Dot。 */
  dotName: string;
  archived: boolean;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
}) {
  const { queryClient } = useServices();
  const detail = useMemory(memoryId);
  const [saved, setSaved] = useState<unknown>(null);
  const [deleting, setDeleting] = useState(false);
  const reload = () => void queryClient.invalidateQueries({ queryKey: qk.memory(memoryId) });
  if (detail.isPending || detail.error) {
    return (
      <DrawerPanel kicker="记忆" title={dotName}>
        {detail.isPending ? <Loading /> : <ErrorBox error={detail.error} />}
      </DrawerPanel>
    );
  }
  const { memory: m, usage } = detail.data;
  if (m.dotId !== dotId) {
    return <DrawerPanel kicker="记忆" title={dotName}>这条记忆不属于当前 Dot，请检查链接。</DrawerPanel>;
  }
  const deleted = m.status === "deleted";
  return (
    <DrawerPanel
      kicker="记忆"
      title={dotName}
      tools={
        !deleted && (
          <Menu
            label="更多操作"
            items={[
              !archived && !editing && !history && { label: t.common.edit, icon: "edit", onSelect: () => onEditingChange(true) },
              { label: t.common.remove, icon: "trash", danger: true, onSelect: () => setDeleting(true) },
            ]}
          />
        )
      }
      footer={
        !archived &&
        !deleted &&
        !history &&
        !editing && (
          <Button size="sm" icon="edit" onClick={() => onEditingChange(true)}>
            {t.common.edit}
          </Button>
        )
      }
    >
      <section className="mem-detail-top">
        <h2 className={`mem-detail-title${deleted ? " is-deleted" : ""}`}>{m.title}</h2>
        <div className="mem-detail-tags">
          <Tag>{label(memoryType, m.type)}</Tag>
          {deleted && <Tag>已删除</Tag>}
          <span>第 {m.rev} 版</span>
        </div>
        <nav className="tabs mem-detail-tabs" aria-label="这条记忆">
          <a href={links.memoryOf(dotId, memoryId)} className={`tab${!history ? " is-active" : ""}`} aria-current={!history ? "page" : undefined}>
            全文
          </a>
          <a href={links.memoryOf(dotId, memoryId, true)} className={`tab${history ? " is-active" : ""}`} aria-current={history ? "page" : undefined}>
            历史
          </a>
        </nav>
      </section>
      <section>
        {history ? (
          <WriteHistory filter={{ memoryId }} chiefId={chiefId} onReload={reload} archived={archived} />
        ) : editing && !deleted && !archived ? (
          <MemoryEditForm
            memory={m}
            onDone={(result) => {
              onEditingChange(false);
              setSaved(result);
            }}
          />
        ) : (
          <div className="stack">
            {deleted && <div className="notice info">{archived ? "这条记忆已删除，归档后无法恢复。" : "这条记忆已经删除，Dot 看不到它了。要恢复，在“历史”里撤销那次删除。"}</div>}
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
                <span>
                  {m.createdBy === "user" ? "你" : "Dot"} 建的，最后由{m.updatedBy === "user" ? "你" : " Dot "}在 <When iso={m.updatedAt} /> 改过
                </span>
              </dd>
              <dt>使用</dt>
              <dd>
                {usage ? (
                  <span>
                    读过 {usage.useCount} 次，最近一次 <When iso={usage.lastUsedAt} />
                  </span>
                ) : (
                  "还没被读过全文"
                )}
              </dd>
            </dl>
            <div className="mem-body msg-text">{m.body}</div>
          </div>
        )}
      </section>
      <DeleteMemoryDialog memory={deleting ? m : null} archived={archived} onClose={() => setDeleting(false)} />
    </DrawerPanel>
  );
}
