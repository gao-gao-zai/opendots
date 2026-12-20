// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ManagedMemoryAction, OwnerMemory, OwnerMemoryPage } from "@opendots/contracts";
import { useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { links } from "../../lib/router.ts";
import { EditMemory, layers, ShareMemory } from "./ManagedMemory.tsx";

const status = { current: "当前", archived: "已归档", history: "历史或当前不可编辑", legacy: "旧版，未记录来源" };
const kind = { project: "项目", host: "设备", materials: "本单资料" };

function RecordView({ entry, reload }: { entry: OwnerMemory; reload: () => void }) {
  const { api } = useServices();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { id, version, workOrderId, revision, sessionId, dotId } = entry;
  const context = !entry.sourceId && workOrderId && revision && sessionId && entry.state === "current" ?
    { workOrderId, revision, sessionId, dotId } : null;
  const path = "/managed-memories/" + encodeURIComponent(id);
  const history = useQuery({
    queryKey: ["owner-history", id, version],
    enabled: open && !context && version > 1, retry: false, gcTime: 0,
    queryFn: () => api.get<Pick<OwnerMemory, "version" | "title" | "body">[]>(path + "/history"),
  });
  const action = useCommand((value: ManagedMemoryAction) => value.kind === "delete"
    ? { method: "POST", path: path + "/delete", body: { version } }
    : { method: "POST", path: "/dots/" + encodeURIComponent(dotId) + "/managed-context", body: { workOrderId, revision, sessionId, action: value } },
    { reuseUnknownReceipt: true, onSuccess: () => { setConfirm(false); reload(); } });
  const change = async (value: ManagedMemoryAction) => {
    try { await action.mutateAsync(value); } catch (err) { reload(); throw err; }
  };
  const shared = !!entry.sourceId;
  return <details className="fold" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{entry.dotName} · {layers[entry.layer]} · {entry.title} · {status[entry.state]}</summary>
    {open && <div className="fold-body">
      <p className="muted small">{dotId} · 授权代次 {entry.generation} · 记忆 {id} · 第 {version} 版</p>
      {workOrderId && entry.scopeKind && <p>
        来源单 {workOrderId} · 第 {revision} 版 · {kind[entry.scopeKind]} {entry.resourceId ?? (entry.scopeKind === "host" ? "本机" : "")}
      </p>}
      {shared && <p>已确认的共享副本 · {entry.shareTarget === "resource" ? "仅限来源项目或设备" : "此 Dot 的全部已授权项目与任务"} · 来源记忆 {entry.sourceId} {entry.sourceVersion && "第 " + entry.sourceVersion + " 版"}</p>}
      <p className="msg-text">{entry.body}</p>
      <ErrorBox error={action.error ?? history.error} />
      {context ? <>
        <EditMemory context={context} entry={entry} change={change} pending={action.isPending} />
        <ShareMemory source={entry} context={context} dotName={entry.dotName}
          resource={entry.scopeKind === "project" ? "项目 " + entry.resourceId : entry.scopeKind === "host" ? "设备 " + (entry.resourceId ?? "本机") : null}
          change={change} pending={action.isPending} />
      </> : <>
        <p>{shared ? "副本不能直接修改。请撤销共享后从来源重新预览并确认。" : "只可查阅和删除。"}</p>
        {history.isFetching && <Loading />}
        {!history.error && history.data?.map(v => <details key={v.version}>
          <summary>第 {v.version} 版 · {v.title}</summary>
          <p className="msg-text">{v.body}</p>
        </details>)}
      </>}
      <Button disabled={action.isPending} onClick={() => setConfirm(true)}>{shared ? "撤销共享并删除副本" : "删除记忆"}</Button>
      <ConfirmDialog open={confirm} title={shared ? "撤销共享并删除此副本？" : "永久删除此记忆？"}
        confirmLabel="确认删除" pending={action.isPending} error={action.error} onCancel={() => setConfirm(false)}
        onConfirm={() => { void change({ kind: "delete", id, version }).catch(() => {}); }}>
        <p>{entry.title} · 第 {version} 版</p>
        <p>{shared ? "来源不变。" : "同时删除基于此记忆创建的副本。"}相关记忆历史和索引也会清除。已发送的对话和外部副本仍可能保留。</p>
      </ConfirmDialog>
    </div>}
  </details>;
}

function ArchiveList({ dotId }: { dotId?: string }) {
  const { api, queryClient } = useServices();
  const [q, setQ] = useState("");
  const [offset, setOffset] = useState(0);
  const page = useQuery({
    queryKey: ["owner-memories", dotId, q, offset], retry: false, gcTime: 0, refetchInterval: 5000,
    queryFn: () => api.get<OwnerMemoryPage>("/managed-memories", { ...(dotId && { dotId }), q, offset }),
  });
  const reload = () => {
    for (const name of ["owner-memories", "owner-history", "managed-context", "managed-search", "managed-memory"])
      void queryClient.invalidateQueries({ queryKey: [name] });
  };
  const data = page.error ? undefined : page.data;
  return <div className="fold-body">
    <p>仅在已解锁的本人网页显示。撤销共享后不再向新轮次提供副本。清理历史消息中的敏感内容请使用<a href={links.settings("purge")}>清除泄露</a>。</p>
    <label>搜索受管记忆 <input type="search" maxLength={256} value={q} onChange={e => { setQ(e.target.value); setOffset(0); }} /></label>
    <Button size="sm" disabled={page.isFetching} onClick={reload}>刷新</Button>
    <ErrorBox error={page.error} />
    {page.isPending && <Loading />}
    {data && !data.items.length && <p>本页没有匹配的受管记忆。</p>}
    {data?.items.map(entry => <RecordView key={entry.id + ":" + entry.version + ":" + entry.state} entry={entry} reload={reload} />)}
    {(offset > 0 || data?.more) && <>
      <Button disabled={!offset} onClick={() => setOffset(offset - 30)}>上一页</Button>
      <Button disabled={!data?.more} onClick={() => setOffset(offset + 30)}>下一页</Button>
    </>}
  </div>;
}

export function ManagedMemoryArchive({ dotId }: { dotId?: string }) {
  const [open, setOpen] = useState(false);
  const locked = useReadOnly();
  if (locked) return <p>解锁后才能查看受管记忆。</p>;
  return <details className="fold" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>受管记忆与历史 · {dotId ? "此 Dot" : "全部 Dot（含归档）"}</summary>
    {open && <ArchiveList dotId={dotId} />}
  </details>;
}
