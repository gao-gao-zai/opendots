// SPDX-License-Identifier: GPL-3.0-or-later
import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { goalReport, type GoalCoordinationAnswer, type GoalCoordinationRequest, type GoalOrigin, type WorkOrder } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import type { Directory } from "../work-orders/goalDraft.ts";
import { CoordinationDraft, RetainedCoordinationDraft, type CoordinationEdits } from "./CoordinationDraft.tsx";

export function nextCoordinationRequest(goalId: string, origin: GoalOrigin, generation: number, orders: WorkOrder[], prompt: string): GoalCoordinationRequest | null {
  const report = goalReport(orders);
  if (!report || orders.some(o => o.managed?.goalId !== goalId || o.managed.coordination?.coordinatorId !== origin.dotId ||
      o.managed.paused || o.managed.blockedBy || o.managed.changedHead) || !prompt.trim() || prompt.trim().length > 6000) return null;
  // A fresh request never carries the previous answer's adoption basis or command identifier.
  return { commandId: crypto.randomUUID(), goalId, origin: { dotId: origin.dotId, sessionId: origin.sessionId }, generation,
    prompt: prompt.trim(), revisions: report.rows.map(row => ({ workOrderId: row.id, revision: row.revision })) };
}

/** All text stays in memory until the owner explicitly uses the encrypted server draft. */
export function CoordinationWorkspace({ goalId, origin, generation, orders, d, initialPrompt, disconnected, done, adopted }: {
  goalId: string; origin: GoalOrigin; generation: number; orders: WorkOrder[]; d: Directory & { error?: unknown };
  initialPrompt: string; disconnected: boolean; done: (message: string, id?: string) => void;
  adopted?: (message: string, id?: string) => void;
}) {
  const { api, queryClient } = useServices();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [retained, setRetained] = useState("");
  const [needsLoad, setNeedsLoad] = useState(false);
  const [version, setVersion] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const report = goalReport(orders);
  const sourceRequest = useRef<GoalCoordinationRequest | null>(null);
  const edits = useRef<CoordinationEdits>(new Map());
  const source = { goalId, origin: { dotId: origin.dotId, sessionId: origin.sessionId }, generation };
  const chief = d.dots.find(dot => dot.id === origin.dotId);
  const available = !disconnected && !d.error && !!chief && chief.role === "chief" && !chief.archivedAt && !chief.rotating && !chief.compacting &&
    chief.currentSessionId === origin.sessionId && (chief.contextGeneration ?? 1) === generation;
  const coordination = useMutation({ retry: false, mutationFn: (receiptOnly: boolean) => {
    if (!available) throw Error("协调来源已变化，请回原目标核对");
    if (!sourceRequest.current) sourceRequest.current = nextCoordinationRequest(goalId, origin, generation, orders, prompt);
    if (!sourceRequest.current) throw Error("请核对本目标当前成员、版本及输入长度");
    return api.post<GoalCoordinationAnswer>("/goals/coordinate", { ...sourceRequest.current, receiptOnly });
  } });
  // The original suggestions stay available for comparison even when the
  // owner shortens a long draft for the next request.
  const draftText = needsLoad ? retained : prompt;
  async function saved(action: "coordination-save" | "coordination-read" | "coordination-delete") {
    if (!available || busy) return;
    setBusy(true); setNotice("");
    try {
      const body = action === "coordination-save" ? { action, source, version, draft: { text: draftText,
        revisions: orders.map(o => ({ workOrderId: o.id, revision: o.managed!.revision })) } } :
        action === "coordination-delete" ? { action, source, version } : { action, source };
      const result = await api.post<{ version?: string; expires?: string; draft?: { text: string } | null; stale?: boolean }>("/goals/drafts", body);
      if (action === "coordination-read") {
        if (!result.draft) { setVersion(null); setNotice("本会话与原目标没有可恢复的协调草稿。"); return; }
        setRetained(result.draft.text); setNeedsLoad(true); setVersion(result.version!);
        setNotice(result.stale ? "原成员或版本已变化。已恢复文字，请载入下一轮，按当前版本重新协调。" : "已恢复剩余建议文字；未恢复采用票据或批准。");
      } else if (action === "coordination-save") {
        setVersion(result.version!); setNotice("已加密保存，最晚 " + new Date(result.expires!).toLocaleString() + " 到期。关闭后可在本目标恢复。");
      } else { setVersion(null); setNotice("已删除加密草稿，已登记任务保持不变。"); }
    } catch { setNotice("草稿、来源或会话已变化。保存未确认，请先恢复核对，避免覆盖已有草稿。"); }
    finally { setBusy(false); }
  }
  const submitted = sourceRequest.current;
  const sourceMatches = !!submitted && !!report && submitted.revisions.length === report.rows.length &&
    submitted.revisions.every(r => report.rows.some(w => w.id === r.workOrderId && w.revision === r.revision));
  // A refresh may temporarily return only part of the goal. Keep restored
  // text mounted, but do not accept new requests or saves at that point.
  if (!report && !retained && !submitted) return null;
  return <section className="goal-summary" aria-label="总 Dot 持续协调">
    <strong>由总 Dot 协调这个目标</strong>
    <p>下一轮只发送下方输入和当前目标的序号、版本、状态、依赖及验收数量，可能再次计费。建单、派发与批准仍须逐项确认。</p>
    <Button viewOnly disabled={!available || !report || busy || coordination.isPending} onClick={() => void saved("coordination-read")}>恢复本目标协调草稿</Button>
    {available && retained && <>
      <RetainedCoordinationDraft text={retained} resumable />
      <p>{needsLoad ? "保存上方剩余建议的原文。" : "现在保存下方「下一轮协调输入」的最新文字。更新草稿将覆盖上次保存的内容。"}</p>
      <Button disabled={!report || !draftText.trim() || draftText.trim().length > 600000 || busy || coordination.isPending} onClick={() => void saved("coordination-save")}>{version ? "更新加密协调草稿" : "加密保存协调草稿"}</Button>
      {version && <Button disabled={busy || coordination.isPending} onClick={() => void saved("coordination-delete")}>删除加密协调草稿</Button>}
      <Button viewOnly disabled={busy || coordination.isPending} onClick={() => {
        setPrompt(retained); setNeedsLoad(false); sourceRequest.current = null; edits.current.clear(); coordination.reset();
        setNotice("已载入下一轮输入，请核对当前版本并明确确认请求。未调用模型。");
      }}>{needsLoad ? "将剩余建议载入下一轮输入" : "用上方原文替换下一轮输入"}</Button>
    </>}
    {!available && <p role="alert">协调会话、授权或连接已变化，不能展示或续用原建议。</p>}
    {available && !needsLoad && <>
      <label>下一轮协调输入<textarea aria-label="下一轮协调输入" rows={8} value={prompt}
        disabled={busy || coordination.isPending || coordination.isSuccess || coordination.isError} onChange={event => { setPrompt(event.target.value); setNotice(""); }} /></label>
      {prompt.trim().length > 6000 && <p role="alert">本轮输入最多 6000 字，请在上方选择本轮需要的内容；上方的完整原文仅供对照。</p>}
      <Button disabled={busy || coordination.isPending || coordination.isSuccess ||
        (!coordination.isError && !nextCoordinationRequest(goalId, origin, generation, orders, prompt))}
        onClick={() => coordination.mutate(coordination.isError)}>{coordination.isError ? "只核对原回执" : "确认请求总 Dot 一次"}</Button>
      {coordination.isError && <p role="alert">送达或结果未确认。仅核对原回执，不重发。关闭后再次请求可能重复计费。</p>}
      <ErrorBox error={coordination.error} />
      {coordination.data && <p className="msg-text" role="status">{coordination.data.result}</p>}
      {coordination.data && !sourceMatches && <p role="alert">成员或版本已变化，旧建议不能采用。请重新核对当前任务。</p>}
      {coordination.data && sourceMatches && sourceRequest.current && <CoordinationDraft answer={coordination.data} source={sourceRequest.current}
        edits={edits.current} d={d} orders={orders} done={(message, id, remaining) => {
          sourceRequest.current = null; edits.current.clear(); coordination.reset();
          adopted?.(message, id);
          if (remaining) { setRetained(remaining); setNeedsLoad(true); setNotice(message); }
          else done(message, id);
          void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
          void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
        }} />}
    </>}
    {notice && <p role="status">{notice}</p>}
    <p>仅保存文字与来源版本，最长七天，仅原配对浏览器和原总 Dot 会话可恢复。未保存的文字在关闭或刷新后清除。不会保存采用票据、负责人选择或批准。</p>
  </section>;
}
