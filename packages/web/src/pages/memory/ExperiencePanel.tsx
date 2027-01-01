// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExperiencePreviewRequest, type ExperiencePage, type ExperienceRecord, type ExperienceScope } from "@opendots/contracts";
import { experienceAddress, experienceCanSave, experienceVisible, experiencesKey, experiencesPath, fetchExperiences, previewExperience, useExperiences, type ExperienceDot } from "../../api/experiences.ts";
import { useOngoingCommand } from "../../api/ongoingCommand.ts";
import { useActivityDisconnected } from "../../api/activity.ts";
import { useDot, useDots } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { watchTime } from "../../api/watches.ts";
import { Button } from "../../components/Button.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { dialogueKey, dialogueOrigin, dialoguePath, type DialoguePage } from "../dots/dialogue.ts";
import "../activity/ongoing.css";

const stateLabels = { preview: "待确认保存", saved: "已保存", rejected: "已拒绝保存", revoked: "已撤销", invalidated: "来源已不可用" };
const scopeLabels = { conversation: "当前会话", personal: "个人偏好", project: "指定项目", task: "指定任务版本" };
export function ExperienceSummary({ item }: { item: ExperienceRecord }) {
  if (!experienceVisible(item)) return <p role="status">来源已不可用，原正文和草案不再显示或复用。</p>;
  return <div className="ongoing-summary"><strong>{item.title}</strong><p>{stateLabels[item.state]} · 第 {item.version} 版</p>
    <p>范围：{item.scopeLabel}</p><p className="ongoing-text">{item.body}</p>
    <p>来源：{item.source.label}</p><details><summary>查看本人提交的来源原句</summary><p className="ongoing-text">{item.source.text}</p></details>
    <p>{item.notice}</p>{item.currentRestriction && <p className="notice" role="status">本次明确限制：{item.currentRestriction}。拒绝保存或撤销经验不会撤销本次限制。</p>}
  </div>;
}

export function ExperienceReview({ dot, text, task, onDone, onCancel }: {
  task?: Extract<ExperienceScope, { kind: "task" }>;
  dot: ExperienceDot; text: string; onDone: (message: string) => void; onCancel: () => void;
}) {
  const { api, live, queryClient } = useServices();
  const disconnected = useActivityDisconnected();
  const readOnly = useReadOnly();
  const command = useOngoingCommand();
  const records = useExperiences(dot);
  const [sourceText, setSourceText] = useState(text);
  const [title, setTitle] = useState(text.slice(0, 80));
  const [body, setBody] = useState(text);
  const [scope, setScope] = useState<ExperienceScope>(task ?? { kind: "conversation" });
  const [preview, setPreview] = useState<ExperienceRecord | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const deciding = useRef(false);
  const [error, setError] = useState<unknown>(null);
  const generation = useRef(0);
  const address = experienceAddress(dot);
  const addressKey = JSON.stringify(address);
  const projects = useQuery({ queryKey: dialogueKey(dot),
    queryFn: () => api.get<DialoguePage>(dialoguePath(dot.id), { ...dialogueOrigin(dot), sessionId: dot.currentSessionId ?? "" }),
    enabled: scope.kind === "project" && !disconnected && !readOnly, retry: false, staleTime: 0 });
  const input = { address, title, body, scope, sourceText };
  const signature = JSON.stringify(input);
  const disabled = disconnected || readOnly || busy || command.busy;
  const needsProject = /项目/u.test(sourceText) && scope.kind !== "project" && scope.kind !== "task";
  const parsed = ExperiencePreviewRequest.safeParse(input);
  const review = async () => {
    if (!live.isLive() || readOnly || !parsed.success) return;
    const ticket = ++generation.current;
    setBusy(true); setChecked(null); setError(null);
    try {
      const item = await previewExperience(api, dot.id, { ...parsed.data, ...(preview && { previousId: preview.id }) });
      if (ticket !== generation.current || !live.isLive()) return;
      await queryClient.cancelQueries({ queryKey: experiencesKey(dot) });
      if (ticket !== generation.current || !live.isLive()) return;
      setPreview(item); setChecked(signature);
      queryClient.setQueryData<ExperiencePage>(experiencesKey(dot), old => ({ enabled: true,
        items: [item, ...(old?.items ?? []).filter(previous => previous.id !== item.id && previous.id !== preview?.id)] }));
    } catch (cause) { if (ticket === generation.current) setError(cause); }
    finally { if (ticket === generation.current) setBusy(false); }
  };
  useEffect(() => { void review(); return () => { ++generation.current; }; }, [dot.id, addressKey]);
  useEffect(() => { if (disconnected) { ++generation.current; setChecked(null); setBusy(false); } }, [disconnected]);
  useEffect(() => {
    if (!preview || preview.state !== "preview") return;
    const timer = setTimeout(() => setChecked(null), Math.min(2_147_483_647, Math.max(0, preview.expiresAt - Date.now())));
    return () => clearTimeout(timer);
  }, [preview?.id, preview?.expiresAt, preview?.state]);
  useEffect(() => {
    const current = preview && records.data?.items.find(item => item.id === preview.id);
    if (current && current.version > preview!.version) {
      setPreview(current); setChecked(null);
      if (!experienceVisible(current)) { setBody(""); setSourceText(""); setTitle(""); }
    }
  }, [records.data, preview]);
  const currentRecord = preview && records.data?.items.find(item => item.id === preview.id);
  const validatingSource = records.isFetching || !!records.error || disconnected;
  const valid = !!preview && !validatingSource && !!currentRecord && currentRecord.version === preview.version && checked === signature && !needsProject && experienceCanSave(preview, Date.now());
  const decide = async (action: "save" | "reject" | "revoke") => {
    if (!preview || disabled || deciding.current || (action === "save" && !valid)) return;
    deciding.current = true; setBusy(true); setError(null);
    try {
      const page = await fetchExperiences(api, dot);
      const current = page.items.find(item => item.id === preview.id);
      if (!live.isLive() || !page.enabled || !current || current.version !== preview.version || !experienceVisible(current)) throw new Error("经验版本或来源已变化，请重新核对。");
      const item = await command.run<ExperienceRecord>(experiencesPath(dot.id) + "/" + encodeURIComponent(preview.id) + "/decide", { address, version: preview.version, action });
      setPreview(item); setChecked(null);
      onDone(action === "save" ? "经验已保存，可在记忆页撤销。经验不会授予执行权限。" : action === "revoke" ? "经验已撤销，本次明确限制仍然有效。" : "未长期保存。本次明确限制仍然有效。");
    } catch (cause) { setError(cause); setChecked(null); void records.refetch(); }
    finally { deciding.current = false; setBusy(false); }
  };
  if (preview && ["saved", "rejected", "revoked", "invalidated"].includes(preview.state)) return <section className="ongoing-card" aria-label="经验保存回执">
    {validatingSource ? <p role="status">正在重新核实经验来源，当前正文暂不展示。</p> : <ExperienceSummary item={preview} />}<ErrorBox error={error ?? command.error} />
    {preview.state === "saved" && <Button disabled={disabled} onClick={() => void decide("revoke")}>撤销刚保存的经验</Button>}
    <Button viewOnly disabled={command.busy} onClick={onCancel}>收起经验回执</Button>
  </section>;
  return <section className="ongoing-card" aria-label="经验保存预览">
    <h3>预览可复用经验</h3><p>仅保存本人明确提交的规则、范围和来源。修改后需要重新核对；拒绝长期保存不撤销本次明确限制。</p>
    {disconnected && <p className="notice" role="status">连接已中断，经验暂不可确认。恢复后重新核对。</p>}
    {validatingSource && <p role="status">正在核实经验来源；核实期间原预览正文暂不展示。</p>}
    {!validatingSource && <fieldset className="ongoing-fields" disabled={disabled}><legend>拟保存内容与范围</legend>
      <label>本人提交的来源原句<textarea aria-label="经验来源原句" value={sourceText} maxLength={1500} onChange={event => { setSourceText(event.target.value); setChecked(null); }} /></label>
      <label>经验标题<input aria-label="经验标题" value={title} maxLength={160} onChange={event => { setTitle(event.target.value); setChecked(null); }} /></label>
      <label>经验规则<textarea aria-label="经验规则" value={body} maxLength={4000} onChange={event => { setBody(event.target.value); setChecked(null); }} /></label>
      <label>保存范围<select aria-label="经验保存范围" value={scope.kind} onChange={event => {
        setChecked(null); setScope(event.target.value === "task" && task ? task : event.target.value === "project" ? { kind: "project", projectId: "" } : { kind: event.target.value as "conversation" | "personal" });
      }}>{(["conversation", "project", "personal"] as const).map(kind => <option key={kind} value={kind}>{scopeLabels[kind]}</option>)}{task && <option value="task">引用的任务 · 第 {task.revision} 版</option>}</select></label>
      {scope.kind === "project" && <label>已获准项目<select aria-label="经验项目范围" value={scope.projectId} onChange={event => { setScope({ kind: "project", projectId: event.target.value }); setChecked(null); }}><option value="">请选择具体项目</option>
        {(projects.data?.experienceProjects ?? []).map(project => <option key={project.id} value={project.id} disabled={project.unavailable}>{project.name} · {project.id}{project.unavailable ? "（暂不可用）" : ""}</option>)}
      </select></label>}
    </fieldset>}
    {needsProject && <p role="status">原句涉及项目，请选择指定项目并重新核对，不能按同名项目自动继承。</p>}
    {scope.kind === "project" && <ErrorBox error={projects.error} />}
    {busy && <Loading />}<ErrorBox error={error ?? command.error ?? records.error} />
    {preview && !validatingSource && <ExperienceSummary item={preview} />}
    {preview?.state === "preview" && <p>本次保存预览有效至 {watchTime(preview.expiresAt)}。</p>}
    {!valid && !busy && <p role="status">内容或范围变更后，先重新核对再保存。</p>}
    <div className="activity-actions"><Button disabled={disabled || !parsed.success} onClick={() => void review()}>核对经验保存预览</Button>
      <Button variant="primary" disabled={disabled || !valid} onClick={() => void decide("save")}>确认保存经验</Button>
      <Button disabled={disabled || !preview || preview.state !== "preview" || !experienceVisible(preview)} onClick={() => void decide("reject")}>拒绝长期保存</Button>
      <Button viewOnly disabled={command.busy} onClick={onCancel}>关闭经验预览</Button></div>
  </section>;
}

function ScopedExperiences({ dot }: { dot: ExperienceDot }) {
  const { api, live } = useServices();
  const query = useExperiences(dot);
  const disconnected = useActivityDisconnected();
  const readOnly = useReadOnly();
  const command = useOngoingCommand();
  const [confirmation, setConfirmation] = useState<{ item: ExperienceRecord; action: "revoke" | "source" } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const lock = useRef(false);
  const disabled = disconnected || readOnly || query.isFetching || command.busy || checking;
  const act = async () => {
    if (!confirmation || disabled || lock.current) return;
    lock.current = true; setChecking(true); setError(null);
    try {
      const page = await fetchExperiences(api, dot);
      const current = page.items.find(item => item.id === confirmation.item.id);
      if (!live.isLive() || !page.enabled || !current || current.version !== confirmation.item.version || !experienceVisible(current)) throw new Error("经验版本或来源已变化，请重新核对。");
      const path = experiencesPath(dot.id);
      await command.run(confirmation.action === "source" ? path + "/sources/" + encodeURIComponent(current.source.id) + "/delete" : path + "/" + encodeURIComponent(current.id) + "/decide",
        confirmation.action === "source" ? { address: experienceAddress(dot), version: current.source.version } : { address: experienceAddress(dot), version: current.version, action: "revoke" });
      setConfirmation(null); setNotice(confirmation.action === "source" ? "来源已清除，派生经验、草案及后续检索不再使用其内容。" : "经验已撤销，本次明确限制仍然有效。");
    } catch (cause) { setError(cause); }
    finally { lock.current = false; setChecking(false); void query.refetch(); }
  };
  // Do not keep displaying source text while revalidating after deletion or revocation.
  const data = query.error || query.isFetching || disconnected ? undefined : query.data;
  return <div className="ongoing-card" aria-label="经验管理">
    <p>经验仅影响当前范围内的建议，不能批准执行、联网、发布或费用。</p>
    {notice && <p role="status">{notice}</p>}
    {disconnected && <p role="status">连接已中断，恢复后重新核实来源再查看经验。</p>}
    {query.isFetching && <Loading />}<ErrorBox error={error ?? command.error ?? query.error} />
    {data && !data.enabled && <p>可复用经验尚未开启。</p>}
    {data?.enabled && !data.items.length && <p>当前范围还没有可复用经验。</p>}
    {data?.enabled && <ul className="activity-rows">{data.items.map(item => <li key={item.id} className="activity-row"><ExperienceSummary item={item} />
      {experienceVisible(item) && <div className="activity-actions">
        {item.state === "saved" && <Button size="sm" disabled={disabled} onClick={() => setConfirmation({ item, action: "revoke" })}>撤销这条经验</Button>}
        <Button size="sm" disabled={disabled} onClick={() => setConfirmation({ item, action: "source" })}>清除这条经验来源</Button>
      </div>}
      {confirmation?.item.id === item.id && <div className="notice"><p>{confirmation.action === "source" ? "清除来源后，相关经验、预览和检索内容不再恢复。" : "撤销后不再用于后续建议。"}本次明确限制仍然有效。</p>
        <Button variant="danger" disabled={disabled} onClick={() => void act()}>{confirmation.action === "source" ? "确认清除经验来源" : "确认撤销经验"}</Button>
        <Button viewOnly disabled={command.busy || checking} onClick={() => setConfirmation(null)}>保留</Button></div>}
    </li>)}</ul>}
    <Button viewOnly disabled={disconnected || query.isFetching || command.busy || checking} onClick={() => void query.refetch()}>重新核对经验列表</Button>
  </div>;
}

function DotExperiences({ dotId }: { dotId: string }) {
  const dot = useDot(dotId);
  if (dot.error) return <ErrorBox error={dot.error} />;
  if (!dot.data) return <Loading />;
  return <ScopedExperiences key={JSON.stringify([dotId, dot.data.currentSessionId, dot.data.contextGeneration])} dot={dot.data} />;
}
function ExperienceArchiveBody({ dotId }: { dotId?: string }) {
  const dots = useDots();
  const [selected, setSelected] = useState(dotId ?? "");
  return <div className="fold-body">
    {!dotId && <label>查看经验所属 Dot<select aria-label="经验所属 Dot" value={selected} onChange={event => setSelected(event.target.value)}><option value="">请选择 Dot</option>
      {(dots.data?.items ?? []).map(dot => <option key={dot.id} value={dot.id}>{dot.name}</option>)}</select></label>}
    {selected ? <DotExperiences dotId={selected} /> : <p>请选择 Dot，按当前会话和已获准范围查看经验。</p>}
  </div>;
}
export function ExperienceArchive({ dotId }: { dotId?: string }) {
  const [open, setOpen] = useState(false);
  const readOnly = useReadOnly();
  if (readOnly) return <p>解锁后才能查看和管理可复用经验。</p>;
  return <details className="fold" onToggle={event => setOpen(event.currentTarget.open)}><summary>可复用经验 · 来源、范围与撤销</summary>
    {open && <ExperienceArchiveBody key={dotId ?? "all"} dotId={dotId} />}
  </details>;
}
