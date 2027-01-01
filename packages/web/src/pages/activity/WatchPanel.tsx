// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import type { WatchDraft, WatchItem, WatchPage, WatchPreview, WatchRule } from "@opendots/contracts";
import { fetchWatches, localDateInput, localTimeZone, previewWatch, useWatches, watchDraft, watchTime } from "../../api/watches.ts";
import { useOngoingCommand } from "../../api/ongoingCommand.ts";
import { useActivityDisconnected } from "../../api/activity.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import "./ongoing.css";

const statuses = { active: "关注中", paused: "已暂停", revoked: "授权已失效", expired: "已过期" };
export function watchCondition(rule: WatchRule): string {
  if (rule.kind === "quota") return `${rule.window || "待选额度窗口"}低于 ${rule.threshold} ${rule.unit === "percent" ? "%" : rule.unit}`;
  if (rule.kind === "daily") return `每天 ${String(rule.hour).padStart(2, "0")}:${String(rule.minute).padStart(2, "0")}`;
  if (rule.kind === "once") return "指定时间提醒";
  return rule.filter === "issues" ? "本地项目出现新问题" : "本地项目证据发生变化";
}
export function WatchSummary({ item }: { item: WatchItem }) {
  return <div className="ongoing-summary">
    <strong>{item.title}</strong><p>{statuses[item.status]} · 第 {item.revision} 版 · {item.dotId}</p>
    <p>来源：{item.source}</p><p>触发条件：{watchCondition(item.rule)}</p>
    {(item.rule.kind === "event" || item.rule.kind === "quota") && <p>检查频率：主控在线时每分钟一次</p>}
    <p>时区：{item.timeZone} · 有效至 {watchTime(item.expiresAt, item.timeZone)}</p>
    <p>上次检查：{watchTime(item.lastCheckAt, item.timeZone)} · 下次检查：{watchTime(item.nextCheckAt, item.timeZone)}</p>
    <p>接收端：本人主控活动 · 只读取已有本地数据，无模型调用及付费</p>
    <p>{item.explanation}</p>
    {item.gap && <p className="notice" role="status">检查缺口：{watchTime(item.gap.from, item.timeZone)} 至 {watchTime(item.gap.to, item.timeZone)}。{item.gap.reason}，不能据此判断一切正常。</p>}
    {item.notice && <div className="notice"><p>最近提醒 · {item.notice.read ? "已读" : "未读"} · {watchTime(item.notice.at, item.timeZone)}</p><p>{item.notice.text}</p></div>}
  </div>;
}

export function WatchFields({ draft, preview, disabled, change }: {
  draft: WatchDraft; preview: WatchPreview; disabled: boolean; change: (draft: WatchDraft) => void;
}) {
  const rule = draft.rule;
  const updateRule = (next: WatchRule) => change({ ...draft, rule: next });
  const selectedSource = rule.kind === "quota" ? preview.sources.find(source => source.id === rule.sourceId) : undefined;
  const date = (value: string) => value ? new Date(value).getTime() : Number.NaN;
  return <fieldset className="ongoing-fields" disabled={disabled}>
    <legend>关注条件</legend>
    <label>关注标题<input aria-label="关注标题" value={draft.title} maxLength={160} onChange={event => change({ ...draft, title: event.target.value })} /></label>
    <label>计划时区<input aria-label="计划时区" value={draft.timeZone} onChange={event => change({ ...draft, timeZone: event.target.value })} /></label>
    <label>有效至（本机时间）<input aria-label="关注有效期" type="datetime-local" value={localDateInput(draft.expiresAt)} onChange={event => change({ ...draft, expiresAt: date(event.target.value) })} /></label>
    {rule.kind === "quota" && <>
      <label>额度来源<select aria-label="关注额度来源" value={rule.sourceId} onChange={event => updateRule({ ...rule, sourceId: event.target.value, window: "" })}>
        <option value="">请选择已有额度来源</option>
        {preview.sources.map(source => <option key={source.id} value={source.id}>{source.name} · {source.platform} · {source.status} · {source.id}</option>)}
      </select></label>
      <label>额度窗口<select aria-label="关注额度窗口" value={rule.window} onChange={event => {
        const window = selectedSource?.windows.find(window => window.label === event.target.value);
        updateRule({ ...rule, window: event.target.value, ...(window && { unit: window.unit }) });
      }}><option value="">请选择窗口</option>{selectedSource?.windows.map(window => <option key={window.label} value={window.label}>{window.label} · {window.unit} · 剩余 {window.remaining ?? "未知"}</option>)}</select></label>
      <label>低于阈值（{rule.unit === "percent" ? "%" : rule.unit}）<input aria-label="关注阈值" type="number" min="0" step="any" value={Number.isFinite(rule.threshold) ? rule.threshold : ""} onChange={event => updateRule({ ...rule, threshold: event.target.value === "" ? Number.NaN : Number(event.target.value) })} /></label>
      {selectedSource && <p>最近读数：{selectedSource.at ?? "未知"} · {selectedSource.detail}。过期后无法判断，不会为关注开启上游刷新。</p>}
    </>}
    {rule.kind === "daily" && <label>每天检查时间（计划时区）<input aria-label="关注每天检查时间" type="time" value={`${String(rule.hour).padStart(2, "0")}:${String(rule.minute).padStart(2, "0")}`} onChange={event => {
      const [hour, minute] = event.target.value.split(":").map(Number); updateRule({ ...rule, hour: hour ?? Number.NaN, minute: minute ?? Number.NaN });
    }} /></label>}
    {rule.kind === "once" && <label>提醒时间（本机时间）<input aria-label="关注提醒时间" type="datetime-local" value={localDateInput(rule.at)} onChange={event => updateRule({ ...rule, at: date(event.target.value) })} /></label>}
    {rule.kind === "event" && <>
      <label>关注项目<select aria-label="关注项目范围" value={rule.projectId ?? ""} onChange={event => updateRule({ ...rule, projectId: event.target.value || null })}>
        <option value="">全部已授权本地项目／待核实范围</option>
        {preview.projects.map(project => <option key={project.id} value={project.id}>{project.name} · {project.id}</option>)}
      </select></label>
      <label>本地变化<select aria-label="关注本地变化类型" value={rule.filter} onChange={event => updateRule({ ...rule, filter: event.target.value as "issues" | "changes" })}><option value="issues">新问题</option><option value="changes">证据变化</option></select></label>
    </>}
  </fieldset>;
}

export function WatchReview({ dotId, text, item, disabled: externalDisabled = false, onDone, onCancel }: {
  dotId: string; text: string; item?: WatchItem; disabled?: boolean; onDone: (message: string) => void; onCancel: () => void;
}) {
  const { api, live } = useServices();
  const disconnected = useActivityDisconnected();
  const readOnly = useReadOnly();
  const command = useOngoingCommand();
  const [preview, setPreview] = useState<WatchPreview | null>(null);
  const [draft, setDraft] = useState<WatchDraft | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const generation = useRef(0);
  const disabled = externalDisabled || disconnected || readOnly || busy || command.busy;
  const review = async (edited?: WatchDraft) => {
    if (!live.isLive() || externalDisabled || readOnly) return;
    const ticket = ++generation.current;
    setBusy(true); setError(null); setChecked(null);
    try {
      const result = await previewWatch(api, { dotId, text, timeZone: edited?.timeZone ?? item?.timeZone ?? localTimeZone(),
        ...(item && { id: item.id, revision: item.revision }), ...(edited && { draft: edited }) });
      if (ticket !== generation.current || !live.isLive()) return;
      setPreview(result); setDraft(result.draft);
      setChecked(result.proof && !result.missing.length ? JSON.stringify(result.draft) : null);
    } catch (cause) { if (ticket === generation.current) setError(cause); }
    finally { if (ticket === generation.current) setBusy(false); }
  };
  useEffect(() => { void review(!text && item ? watchDraft(item) : undefined); return () => { ++generation.current; }; }, [dotId, item?.id, item?.revision, text]);
  useEffect(() => { if (disconnected) { ++generation.current; setChecked(null); setBusy(false); } }, [disconnected]);
  useEffect(() => {
    if (!draft || !Number.isFinite(draft.expiresAt)) return;
    const timer = setTimeout(() => setChecked(null), Math.min(2_147_483_647, Math.max(0, draft.expiresAt - Date.now())));
    return () => clearTimeout(timer);
  }, [draft?.expiresAt]);
  const valid = !!draft && draft.expiresAt > Date.now() && !!preview?.proof && checked === JSON.stringify(draft) && !preview.missing.length;
  return <section className="ongoing-card" aria-label="关注预览">
    <h3>{item ? "修改关注" : "创建关注"}</h3>
    <p>仅使用已有本地事件、定时检查和额度快照。无模型调用及付费，不启用上游刷新，不执行文件或配置变更。</p>
    {text && <p className="ongoing-text">{text}</p>}
    {disconnected && <p role="status" className="notice">连接已中断，恢复后请重新核对关注条件。</p>}
    {busy && <Loading />}
    <ErrorBox error={error ?? command.error} />
    {draft && preview && <>
      <WatchFields draft={draft} preview={preview} disabled={disabled} change={value => { ++generation.current; setDraft(value); setChecked(null); }} />
      <p>来源：{preview.source}</p><p>{preview.explanation}</p>
      {(draft.rule.kind === "event" || draft.rule.kind === "quota") && <p>检查频率：主控在线时每分钟一次</p>}
      <p>接收端：本人主控活动 · 下次检查：{watchTime(preview.nextCheckAt, draft.timeZone)}</p>
      {!!preview.missing.length && <ul role="status">{preview.missing.map((message, i) => <li key={i}>{message}</li>)}</ul>}
      {!valid && <p role="status">请补全条件并重新核对；当前草案尚不能确认。</p>}
      <div className="activity-actions">
        <Button disabled={disabled} onClick={() => void review(draft)}>核对关注条件</Button>
        <Button variant="primary" disabled={disabled || !valid} onClick={() => {
          if (!draft || !preview.proof || !valid) return;
          void command.run<WatchPage>("/watches", { action: item ? "edit" : "create", dotId, draft, proof: preview.proof,
            ...(item && { id: item.id, revision: item.revision }) }).then(() => onDone(item ? "关注已修改，可在活动的持续关注中管理。" : "关注已创建，可在活动的持续关注中管理。"), () => { setChecked(null); });
        }}>{item ? "确认修改关注" : "确认创建关注"}</Button>
      </div>
    </>}
    {!draft && !busy && <Button disabled={disabled} onClick={() => void review()}>重新获取关注预览</Button>}
    <Button viewOnly disabled={command.busy} onClick={onCancel}>关闭关注预览</Button>
  </section>;
}

export function WatchManager({ dotId, text = "", requestedAction = "list", onDone }: {
  dotId?: string; text?: string; requestedAction?: "list" | "edit" | "pause" | "resume" | "delete"; onDone?: (message: string) => void;
}) {
  const { api, live } = useServices();
  const query = useWatches(dotId);
  const disconnected = useActivityDisconnected();
  const readOnly = useReadOnly();
  const command = useOngoingCommand();
  const [editing, setEditing] = useState<WatchItem | null>(null);
  const [deleting, setDeleting] = useState<WatchItem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  const disabled = disconnected || readOnly || query.isFetching || command.busy || checking;
  const act = async (item: WatchItem, action: "pause" | "resume" | "delete" | "read") => {
    if (disabled || checkingRef.current || !live.isLive()) return;
    checkingRef.current = true; setChecking(true); setError(null);
    try {
      const latest = await fetchWatches(api, item.dotId);
      if (!live.isLive()) throw new Error("连接已中断，请恢复后重新核对。");
      const current = latest.items.find(current => current.id === item.id);
      if ((!latest.enabled && action === "resume") || !current || current.revision !== item.revision) throw new Error("关注版本或可见范围已变化，请重新核对列表。");
      await command.run<WatchPage>("/watches", { action, dotId: current.dotId, id: current.id, revision: current.revision });
      const message = action === "read" ? "提醒已标记为已读。" : action === "pause" ? "关注已暂停。" : action === "resume" ? "关注已恢复。" : "关注已删除。以后不会再检查或推送。";
      setDeleting(null); setNotice(message); onDone?.(message);
    } catch (cause) { setError(cause); }
    finally { checkingRef.current = false; setChecking(false); void query.refetch(); }
  };
  const data = query.error ? undefined : query.data;
  if (editing) return <WatchReview key={`${editing.id}:${editing.revision}`} dotId={editing.dotId} item={editing} text={requestedAction === "edit" ? text : ""}
    onCancel={() => setEditing(null)} onDone={message => { setEditing(null); setNotice(message); onDone?.(message); void query.refetch(); }} />;
  return <section className="ongoing-card" aria-label="持续关注管理">
    <h3>持续关注</h3><p>接收端固定为本人主控活动。只读取已有本地数据，无模型调用及付费。</p>
    {text && <p className="ongoing-text">{text}</p>}
    {requestedAction !== "list" && <p>请选择要{({ edit: "修改", pause: "暂停", resume: "恢复", delete: "删除" })[requestedAction]}的具体关注项；同名标题不会合并。</p>}
    {disconnected && <p role="status" className="notice">连接已中断，仅显示上次快照。恢复后重新核对再管理。</p>}
    {notice && <p role="status">{notice}</p>}
    <ErrorBox error={error ?? command.error ?? query.error} />
    {query.isPending && !disconnected && <Loading />}
    {data && !data.enabled && <p>持续关注尚未开启。旧定时任务仍可从原入口查看。</p>}
    {data?.enabled && !data.items.length && <p>当前范围还没有关注项。可在普通对话中明确提出提醒条件。</p>}
    {data && <ul className="activity-rows">{data.items.map(item => <li key={item.id} className="activity-row">
      <WatchSummary item={item} />
      <div className="activity-actions">
        {data.enabled && !["revoked", "expired"].includes(item.status) && <>
          <Button size="sm" disabled={disabled} onClick={() => { setDeleting(null); setEditing(item); }}>修改此关注</Button>
          <Button size="sm" disabled={disabled} onClick={() => void act(item, item.status === "paused" ? "resume" : "pause")}>{item.status === "paused" ? "恢复此关注" : "暂停此关注"}</Button>
        </>}
        {!data.enabled && item.status === "active" && <Button size="sm" disabled={disabled} onClick={() => void act(item, "pause")}>暂停此关注</Button>}
        <Button size="sm" disabled={disabled} onClick={() => setDeleting(item)}>删除此关注</Button>
        {item.notice && !item.notice.read && <Button size="sm" disabled={disabled} onClick={() => void act(item, "read")}>标记提醒已读</Button>}
      </div>
      {deleting?.id === item.id && <div className="notice"><p>删除「{item.title}」后不再检查或推送，这条关注的提醒也会一并清除。</p>
        <Button variant="danger" disabled={disabled} onClick={() => void act(item, "delete")}>确认删除关注</Button><Button viewOnly disabled={command.busy || checking} onClick={() => setDeleting(null)}>保留关注</Button></div>}
    </li>)}</ul>}
    <Button viewOnly disabled={disconnected || query.isFetching || command.busy || checking} onClick={() => void query.refetch()}>重新核对关注列表</Button>
  </section>;
}
