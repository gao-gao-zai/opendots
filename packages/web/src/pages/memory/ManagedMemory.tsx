// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ManagedMemoryAction, MemoryShareDraft, type ManagedContextView, type ManagedMemory } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, SelectRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { ErrorBox } from "../../components/ui.tsx";

export const layers = { task: "本版任务", resource: "项目或设备", personal: "个人偏好", role: "职责约定" };
type Context = Pick<ManagedContextView, "dotId" | "sessionId" | "workOrderId" | "revision">;
type Editor = { change: (action: ManagedMemoryAction) => Promise<unknown>; pending: boolean };

export function MemoryEditor({ change, pending, hasResource }: Editor & { hasResource: boolean }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [layer, setLayer] = useState<"task" | "resource">("task");
  const parsed = ManagedMemoryAction.safeParse({ kind: "save", layer, title, body });
  return <details className="fold">
    <summary>记录一条记忆</summary>
    <div className="fold-body">
      <FormRows>
        <SelectRow label="可见范围" value={layer} onChange={setLayer}
          options={hasResource ? [{ value: "task", label: layers.task }, { value: "resource", label: layers.resource }]
            : [{ value: "task", label: layers.task }]} />
        <TextRow label="记忆标题" maxLength={160} value={title} onChange={setTitle} />
        <TextAreaRow label="内容" hint="最多 8192 字" value={body} onChange={setBody} />
      </FormRows>
      <Button disabled={!parsed.success || pending} onClick={() => {
        if (parsed.success) void change(parsed.data).then(() => { setTitle(""); setBody(""); }, () => {});
      }}>保存记忆</Button>
    </div>
  </details>;
}

export function ShareMemory({ source, context, dotName, resource, change, pending }: Editor & {
  source: ManagedMemory; context: Context; dotName: string; resource: string | null;
}) {
  const { api } = useServices();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [layer, setLayer] = useState<"personal" | "role">("role");
  const [confirm, setConfirm] = useState<Extract<ManagedMemoryAction, { kind: "share" }> | null>(null);
  const { workOrderId, revision, sessionId, dotId } = context;
  const [target, setTarget] = useState<MemoryShareDraft["target"]>(resource ? "resource" : "dot");
  const audiences = { dot: "全部已授权项目与任务", resource: "仅限" + resource + "内的任务" };
  const sourceData = { sourceId: source.id, sourceVersion: source.version, layer, target };
  const parsed = MemoryShareDraft.safeParse({ ...sourceData, content: { title, body } });
  const preview = useMutation({
    gcTime: 0, retry: false,
    mutationFn: (draft: MemoryShareDraft) => api.post<{ title: string; body: string; preview: string }>(
      "/dots/" + encodeURIComponent(dotId) + "/managed-context/preview",
      { address: { workOrderId, revision, sessionId }, draft }),
    onSuccess: (data, draft) => {
      setTitle(data.title);
      setBody(data.body);
      if (draft.content) setConfirm({ ...sourceData, ...data, kind: "share", confirmed: true });
    },
  });
  const busy = pending || preview.isPending;
  return <details className="fold">
    <summary>另存为跨范围记忆</summary>
    <div className="fold-body">
      <p>候选仅在本机处理。自动隐去已知密钥和部分项目细节，请逐字核对其余私有信息。</p>
      <Button disabled={busy} onClick={() => preview.mutate(sourceData)}>生成脱敏候选</Button>
      <ErrorBox error={preview.error} />
      {!preview.isPending && <FormRows>
        <SelectRow label={"共享给「" + dotName + "」的哪些任务"} value={target} onChange={setTarget}
          hint={resource ? "仅限该 Dot，其他 Dot 不可见。" : "资料任务没有跨单资源范围。确认后该 Dot 的其他项目也能读取。"}
          options={resource ? [{ value: "resource", label: audiences.resource }, { value: "dot", label: audiences.dot }]
            : [{ value: "dot", label: audiences.dot }]} />
        <SelectRow label="记忆类别" value={layer} onChange={setLayer}
          options={[{ value: "role", label: layers.role }, { value: "personal", label: layers.personal }]} />
        <TextRow label="副本标题" maxLength={160} value={title} onChange={setTitle} />
        <TextAreaRow label="副本内容" value={body} onChange={setBody} />
      </FormRows>}
      <Button disabled={busy || !parsed.success} onClick={() => { if (parsed.success) preview.mutate(parsed.data); }}>预览共享内容</Button>
      <ConfirmDialog open={!!confirm} title="确认跨范围共享" confirmLabel="确认另存" pending={pending}
        confirmVariant="primary" onCancel={() => setConfirm(null)} onConfirm={() => {
          if (confirm) void change(confirm).then(() => { setTitle(""); setBody(""); setConfirm(null); }, () => setConfirm(null));
        }}>
        {confirm && <>
          <p>受众为「{dotName}」({dotId}) · {audiences[confirm.target]} · {layers[confirm.layer]}。删除来源也会撤销副本。</p>
          <strong>{confirm.title}</strong><p className="msg-text">{confirm.body}</p>
        </>}
      </ConfirmDialog>
    </div>
  </details>;
}

export function EditMemory({ entry, context, change, pending }: {
  entry: ManagedMemory; context: Context; change: (a: ManagedMemoryAction) => Promise<unknown>; pending: boolean;
}) {
  const { api } = useServices();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(entry.title);
  const [body, setBody] = useState(entry.body);
  const { id, version } = entry;
  const history = useQuery({
    queryKey: ["managed-memory", context.sessionId, id, version],
    enabled: open && version > 1, gcTime: 0, retry: false,
    queryFn: () => api.get<Pick<ManagedMemory, "version" | "title" | "body">[]>(
      "/dots/" + encodeURIComponent(context.dotId) + "/managed-context",
      { workOrderId: context.workOrderId, revision: context.revision, sessionId: context.sessionId, history: id }),
  });
  const [confirm, setConfirm] = useState<ManagedMemoryAction | null>(null);
  const parsed = ManagedMemoryAction.safeParse({ kind: "edit", id, version, title, body });
  const previous = confirm?.kind === "restore" ? history.data?.find(v => v.version === confirm.from) : undefined;
  return <details className="fold" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>编辑与历史 · 第 {version} 版</summary>
    {open && <div className="fold-body">
      <FormRows>
        <TextRow label="记忆标题" value={title} onChange={setTitle} maxLength={160} />
        <TextAreaRow label="记忆正文" value={body} onChange={setBody} />
      </FormRows>
      <Button disabled={pending || !parsed.success || (title === entry.title && body === entry.body)}
        onClick={() => { if (parsed.success) setConfirm(parsed.data); }}>核对修改</Button>
      <p>保留最近 20 个旧版本。恢复会生成新版本。</p>
      <ErrorBox error={history.error} />
      {!history.error && history.data?.map(v => <details key={v.version}>
        <summary>第 {v.version} 版 · {v.title}</summary>
        <p className="msg-text">{v.body}</p>
        <Button disabled={pending} onClick={() => setConfirm({ kind: "restore", id, version, from: v.version })}>恢复此版本</Button>
      </details>)}
      <ConfirmDialog open={!!confirm} title={"更新" + layers[entry.layer] + "记忆"} confirmLabel="确认保存" pending={pending}
        onCancel={() => setConfirm(null)} onConfirm={() => { if (confirm) void change(confirm).then(() => setConfirm(null), () => setConfirm(null)); }}>
        {entry.sourceId && <p>{entry.shareTarget === "resource" ? "此 Dot 在本项目或设备内的其他任务也能使用此副本。" : "此 Dot 在所有已授权项目与任务中均能使用此副本。"}请去除私有资料。</p>}
        <strong>{previous?.title ?? title}</strong><p className="msg-text">{previous?.body ?? body}</p>
      </ConfirmDialog>
    </div>}
  </details>;
}
