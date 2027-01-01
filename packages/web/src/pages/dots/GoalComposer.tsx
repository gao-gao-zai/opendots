// SPDX-License-Identifier: GPL-3.0-or-later
import { ChatDotCreationContext } from "./ChatDotCreation.ts";
import { chatDotDraft } from "./chatDotDraft.ts";
import { useContext, useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { configDraftFromText, declinedConfigEdit, requestedConfigChange, settingsHelpTopic, conversationIntent, ongoingIntent, needsConversationContext, preferIntentModel, referencedFact, naturalCandidates, naturalExact, sha256Hex, WORK_ORDER_TERMINAL, type Dot, type WorkOrder } from "@opendots/contracts";
import { useGoalWorkOrders } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { useActivityDisconnected } from "../../api/activity.ts";
import type { ListPage } from "../../api/keys.ts";
import type { WorkOrderSummary, WorkOrderSummaryPage } from "../../api/workOrderSummary.ts";
import { Composer, PREVIEW_ONLY } from "../../components/Composer.tsx";
import { Button } from "../../components/Button.tsx";
import { links } from "../../lib/router.ts";
import { ReadOnlyError, useReadOnly } from "../../lib/readOnly.ts";
import { GoalEditor } from "../work-orders/GoalButton.tsx";
import { MainConsoleSettingsHelp } from "../settings/MainConsoleSettingsHelp.tsx";
import { MainConsoleConfigDraft } from "../settings/MainConsoleConfigDraft.tsx";
import { goalIntent, goalVersion, statusAnswer, type GoalIntent } from "./goalIntent.ts";
import { LazyGoalAction } from "./LazyGoalAction.tsx";
import type { GoalRequest } from "./GoalAction.tsx";
import { useGoalStop } from "./useGoalStop.ts";
import { dialogueDraftKey, dialogueKey, dialogueOrigin, dialoguePath, readDialogueDraft, recentDialogueContext, saveDialogueDraft, useDialogue, type ConversationPlanChoice, type DialogueItem, type ReplyReference } from "./dialogue.ts";
import { dialogueSendMode, dialogueUsageHint } from "./dialogueSend.ts";
import { DialogueContextReview } from "./DialogueContextReview.tsx";
import { planPreviewKey } from "./conversationPlan.ts";
import { ConversationPlans, type PlanProposal } from "./ConversationPlanCard.tsx";
import { LazyResponsibilityCard } from "./LazyResponsibilityCard.tsx";
import { initialExperienceProject, sameExperienceProjects, type ExperienceProject } from "./experienceSelection.ts";
import "./goalPicker.css";
import { MaterialExcerpt } from "./MaterialExcerpt.tsx";
type Semantic = ReturnType<typeof conversationIntent>;
type Bill = {material?:string;text:string;complete:()=>void;reference:ReplyReference|null;modelRevision:string;context:DialogueItem[];contextIds:string[];experienceProjectId?:string;experienceProjects:ExperienceProject[]};
export function GoalComposer({ dot, disabledReason, reference, onReferenceChange, suggestedPlan, onSuggestionHandled }: {
  dot: Dot; disabledReason: string | null; reference: ReplyReference | null; onReferenceChange: (reference: ReplyReference | null) => void;
  suggestedPlan?: ConversationPlanChoice | null; onSuggestionHandled?: () => void;
}) {
  const { api, queryClient } = useServices();
  const readOnly = useReadOnly();
  const disconnected = useActivityDisconnected();
  const dialogue = useDialogue(dot);
  const createDot = useContext(ChatDotCreationContext);
  const origin = dialogueOrigin(dot);
  const originKey = JSON.stringify([dot.id, origin]);
  const live = useRef(originKey); live.current = originKey;
  const revision = useRef(0);
  const unknown = useRef<{body:string;id:string}|null>(null);
  const stop = useGoalStop(originKey);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [config, setConfig] = useState<{ kind: "help" | "edit"; text: string } | null>(null);
  const [billing, setBilling] = useState<Bill | null>(null);
  const [checkingBill, setCheckingBill] = useState(false);
  const [reviewContext, setReviewContext] = useState(false);
  const [choose, setChoose] = useState<{ text: string; complete: () => void; semantic: Semantic; items: WorkOrderSummary[] } | null>(null);
  const [request, setRequest] = useState<{ request: GoalRequest; current: WorkOrder; orders: WorkOrder[] } | null>(null);
  const [proposal, setProposal] = useState<PlanProposal | null>(null);
  const [legacyProposal, setLegacyProposal] = useState<PlanProposal | null>(null);
  const [responsibility, setResponsibility] = useState<{ kind: "watch" | "experience"; text: string; draftKey: string; complete: () => void } | null>(null);
  const currentGroup = useGoalWorkOrders(request?.current.managed?.goalId ?? null);
  const draftKey = dialogueDraftKey(dot, reference?.reference);
  const previousDraftKey=useRef(draftKey);
  // A late refresh must not authorize a send after navigation or a change
  // to the current conversation or its ability to post.
  useEffect(() => () => { ++revision.current; }, [draftKey, disabledReason, readOnly]);
  useEffect(()=> {++revision.current;setBilling(null);setChoose(null);setConfig(null);setReviewContext(false);if(previousDraftKey.current!==draftKey){setProposal(null);setLegacyProposal(null);setResponsibility(null);previousDraftKey.current=draftKey;document.querySelector<HTMLTextAreaElement>("[data-composer]")?.focus();}},[draftKey]);
  useEffect(() => {
    if (!disconnected) return;
    ++revision.current; setBilling(null); setChoose(null); setProposal(null);
  }, [disconnected]);
  useEffect(() => {
    if (!suggestedPlan) return;
    onSuggestionHandled?.();
    const item = dialogue.data?.items.find(row => row.id === suggestedPlan.id && row.state === "answered" && row.text === suggestedPlan.original && row.suggestion?.kind === "proposal" && row.suggestion.draft === suggestedPlan.draft);
    if (!item || disabledReason || readOnly || disconnected || reference) {
      setNotice("这份建议尚未核实，或当前另有引用。请返回原回答重新核对；输入草稿已保留。");
      return;
    }
    ++revision.current; setBilling(null); setChoose(null);
    // An old model suggestion can only redirect using the owner's original words.
    const draft = chatDotDraft(item.text);
    if (draft && createDot) {
      createDot({ draft, returnTo: links.dot(dot.id) });
      return;
    }
    const { draft: text, id: suggestionId } = suggestedPlan;
    const storage = planPreviewKey(dot, text, undefined, suggestionId);
    setProposal({ draftKey, suggestionId, requestId: readDialogueDraft(storage) || crypto.randomUUID(), text, complete: () => {}, reference: null });
  }, [suggestedPlan, onSuggestionHandled, dialogue.data, disabledReason, readOnly, disconnected, reference, dot, draftKey, createDot]);
  const send = useMutation({ mutationFn: async (body: { material?: string; text: string; reference: ReplyReference | null; confirmed: boolean;modelRevision:string;contextIds:string[];experienceProjectId?:string;plain?:true }) => {
    if (readOnly) throw new ReadOnlyError();
    const payload={ ...origin, ...(body.plain && { plain: true }), ...(body.material ? { material: { text: body.material, confirmExcerpt: true } } : {}), text: body.text, ...(body.reference ? { reference: body.reference.reference } : body.contextIds.length ? { contextIds: body.contextIds } : {}), ...(body.experienceProjectId && body.reference?.reference.kind !== "work_order" ? { experienceProjectId: body.experienceProjectId } : {}), confirmModel: body.confirmed,modelRevision:body.modelRevision };
    const encoded=JSON.stringify(payload);
    const attemptKey="opendots:dialogue-attempt:"+sha256Hex(JSON.stringify([dot.id,payload]));
    const attempt=unknown.current?.body===encoded?unknown.current:{body:encoded,id:readDialogueDraft(attemptKey)||crypto.randomUUID()};unknown.current=attempt;saveDialogueDraft(attemptKey,attempt.id);
    const result=await api.post<DialogueItem>(dialoguePath(dot.id), {...payload,requestId:attempt.id});
    if(unknown.current===attempt)unknown.current=null;saveDialogueDraft(attemptKey,"");
    return result;
  }, onSuccess: () => { void queryClient.invalidateQueries({ queryKey: dialogueKey(dot) }); } });
  const answer = async (text: string, complete: () => void, confirmed = false, ref = reference, modelRevision?: string, contextIds: string[] = [], expectedContext: DialogueItem[] = [], experienceProjectId?: string, expectedProjects: ExperienceProject[] = [], material?: string) => {
    if (text.length > 1500) {
      setNotice("每条问题最多 1500 字，请分段后发送。原文已保留。");
      return PREVIEW_ONLY;
    }
    const ticket = ++revision.current;
    if (disconnected || readOnly || disabledReason) { setNotice("当前无法核实回答，请恢复连接或本人权限后重试。原句已保留。"); return PREVIEW_ONLY; }
    // The click authorizes this text only. Fetch a fresh capability/revision;
    // no browser cache or brain change may silently authorize a different model.
    const shownModel = dialogue.data?.model;
    setCheckingBill(true);
    const refresh = await dialogue.refetch({ cancelRefetch: false }).finally(() => setCheckingBill(false));
    if (ticket !== revision.current || live.current !== originKey) return PREVIEW_ONLY;
    if (refresh?.error) {
      setBilling(null);
      setNotice("未能核对最新问答和模型，本次未发送。请重试。");
      return PREVIEW_ONLY;
    }
    const info = refresh.data;
    if (!info?.model.available || !info.model.revision) {
      setNotice(info ? null : "尚未核实可用回答模型，请重试或查看设置帮助。");
      return PREVIEW_ONLY;
    }
    if (!confirmed) {
      const mode = dialogueSendMode(shownModel, info, {
        reference: !!ref, reviewContext,
        followUp: needsConversationContext(text),
      });
      if (mode === "changed") {
        setNotice("当前大脑配置已变化，请核对用量说明后重新发送。原句已保留。");
        return PREVIEW_ONLY;
      }
      if (mode === "direct") {
        await send.mutateAsync({ text, reference: null, confirmed: true, modelRevision: info.model.revision, contextIds: [], plain: true });
        complete();
        return PREVIEW_ONLY;
      }
      const context = ref ? [] : recentDialogueContext(info.items);
      const experienceProjects = ref?.reference.kind === "work_order" ? [] : info.experienceProjects ?? [];
      setBilling({ text, complete, reference: ref, modelRevision: info.model.revision, context, contextIds: needsConversationContext(text) ? context.slice(-1).map(item => item.id) : [], experienceProjects,
        experienceProjectId: info.model.confirmationRequired === false ? undefined : initialExperienceProject(experienceProjects, ref?.reference.kind === "work_order") });
      return PREVIEW_ONLY;
    }
    if (modelRevision !== info.model.revision) {
      setBilling(null);
      setNotice("模型配置已变化，请重新核对本次回答的费用。");
      return PREVIEW_ONLY;
    }
    if (ref?.reference.kind !== "work_order" && !sameExperienceProjects(expectedProjects, info.experienceProjects ?? []) || experienceProjectId && (ref?.reference.kind === "work_order" || !info.experienceProjects?.some(project => project.id === experienceProjectId))) {
      setBilling(null); setNotice("经验项目范围已变化，请重新核对本次回答。原句已保留。"); return PREVIEW_ONLY;
    }
    const context = recentDialogueContext(info.items);
    if (ref && contextIds.length || contextIds.length > 3 || contextIds.some(id => {
      const current = context.find(item => item.id === id);
      const shown = expectedContext.find(item => item.id === id);
      return !current || !shown || current.text !== shown.text || current.answer !== shown.answer;
    })) {
      setBilling(null); setNotice("拟附带的问答已变化，请重新发送并核对本轮上下文。原句已保留。"); return PREVIEW_ONLY;
    }
    const orderedContext = context.filter(item => contextIds.includes(item.id)).map(item => item.id);
    await send.mutateAsync({ material, text, reference: ref, confirmed, modelRevision, contextIds: orderedContext, experienceProjectId });
    complete();
    if (ticket === revision.current) { setBilling(null); setReviewContext(false); }
    return PREVIEW_ONLY;
  };
  const route = async (text: string, complete: () => void, semantic: Semantic, target?: WorkOrderSummary) => {
    if (readOnly) throw new ReadOnlyError();
    const ticket = ++revision.current;
    const valid = () => live.current === originKey && ticket === revision.current;
    if (semantic.kind !== "fact" && semantic.kind !== "control" && semantic.kind !== "config") return PREVIEW_ONLY;
    const operation = semantic.kind === "config" ? { action: "status" as const, address: "", whole: false } : semantic.operation;
    const stopping = operation.action === "pause" || operation.action === "change" && operation.reason === "restriction";
    let selected = target;
    if (!selected && reference?.reference.kind === "work_order") {
      const ref=reference.reference;
      const detail = await api.get<WorkOrder>(`/work-orders/${encodeURIComponent(ref.id)}`);
      if (!valid()) return PREVIEW_ONLY;
      if (!detail.managed || detail.managed.revision !== ref.revision || detail.managed.supersededBy) throw new Error("引用的事项版本已变化，请重新核对引用。");
      selected = { id:detail.id,title:detail.title,dotId:detail.dotId,status:detail.status,updatedAt:detail.updatedAt,managed:detail.managed,inboxGroup:null };
      if (operation.address && !naturalExact({ ...selected, code: sha256Hex(JSON.stringify(selected.id)).slice(0, 8).toUpperCase() }, operation.address)) throw new Error("本次点名对象与引用不一致，请移除原引用并明确选择本次事项。未执行操作。");
    }
    if (!selected) {
      const page = await api.get<WorkOrderSummaryPage>("/work-orders", { managed: 1, view: "summary", purpose: "composer", owner: dot.id, q: operation.address, limit: 40 });
      if (!valid()) return PREVIEW_ONLY;
      // An untargeted stop concerns active work. A named or quoted item must never be silently replaced.
      const rows = stopping && !operation.address && !reference && !page.nextCursor
        ? page.items.filter(item => !WORK_ORDER_TERMINAL.includes(item.status))
        : page.items;
      const candidates = naturalCandidates(rows.map(item => ({ ...item, code: sha256Hex(JSON.stringify(item.id)).slice(0, 8).toUpperCase() })), operation.address ?? "");
      if (!referencedFact(text) && !page.nextCursor && candidates.length === 1 && (!operation.address || naturalExact(candidates[0]!, operation.address))) selected = candidates[0];
      else {
        const items = candidates.length ? candidates : page.items;
        setChoose({ text, complete, semantic, items });
        setNotice(items.length ? "你指哪一项？选择后沿用原句继续核对。" :
          semantic.kind === "fact" ? "没有找到可核实的事项。请核对名称或编号。" :
          "未找到可核实的对象，尚未停止任何任务。可用顶栏暂停 Dot 阻止新工作，并到详情核对在途执行。");
        return PREVIEW_ONLY;
      }
    }
    if(!selected)throw new Error("未选择可核对的事项，未执行操作。");
    const selectedId=selected.id;const selectedRevision=selected.managed.revision;
    const group = await api.get<ListPage<WorkOrder>>("/work-orders", { managed: 1, view: "goal", goalId: selected.managed.goalId });
    if (!valid()) return PREVIEW_ONLY;
    const current = group.items.find(order => order.id === selectedId && order.managed?.revision === selectedRevision && !order.managed.supersededBy && (order.dotId === dot.id || order.managed.coordination?.coordinatorId === dot.id));
    if (!current) throw new Error("原事项已变化或不在当前可见范围，请重新核对。");
    setChoose(null);
    // Do not switch draft context while its retained original instruction is completing.
    if (stopping && !operation.whole) {
      setNotice("正在提交停止，尚未核实在途动作是否停妥。");
      const result = await stop.pause(current, group.items);
      if (valid()) {
        // The stop receipt is authoritative even when the follow-up read fails.
        setNotice(result.message);
        complete();
        if (/改了什么|进度|进展|解释|告诉我|原因|为什么|到哪|怎么样/u.test(text)) {
          let facts = "暂时无法读取后续记录，请到详情核对。";
          try {
            const latest = await api.get<WorkOrder>(`/work-orders/${encodeURIComponent(current.id)}`);
            if (latest.managed && !latest.managed.supersededBy && latest.managed.goalId === current.managed!.goalId &&
                (latest.dotId === dot.id || latest.managed.coordination?.coordinatorId === dot.id)) {
              facts = statusAnswer([latest], text) + " " + (latest.progress?.slice(0, 300) || "尚无进度说明。") +
                " 以上为平台记录，未另行检查文件。";
            }
          } catch { /* Keep the stop receipt visible. */ }
          if (valid()) setNotice(result.message + " " + facts);
        }
      }
      return PREVIEW_ONLY;
    }
    const intent: GoalIntent = semantic.kind === "config" ? { action: "config" }
      : semantic.kind === "fact" ? { action: "query" }
      : stopping ? { action: "pause", whole: true }
      : operation.action === "resume" || operation.action === "cancel" ? { action: operation.action, whole: operation.whole }
      : goalIntent(text);
    setRequest({ current, orders: group.items, request: { intent, text, version: goalVersion(group.items), complete, fromChat: true } });
    return PREVIEW_ONLY;
  };
  const submit = async (text: string, complete: () => void) => {
    ++revision.current;
    setError(null); setNotice(null); setConfig(null); setBilling(null); setChoose(null);
    try {
      setResponsibility(null);
      if (configDraftFromText(text) || /^\s*\{[\s\S]*"(?:field|configEdits|patch|settings|changes)"\s*:/u.test(text)) { setConfig({kind:"edit",text}); return PREVIEW_ONLY; }
      const draft = !reference && !reviewContext && chatDotDraft(text);
      if (draft && createDot) {
        if (readOnly || disconnected || disabledReason) {
          setNotice("请恢复连接和操作权限后再新建 Dot。");
          return PREVIEW_ONLY;
        }
        createDot({ draft, returnTo: links.dot(dot.id), complete });
        return PREVIEW_ONLY;
      }
      const hint = ongoingIntent(text);
      const ongoing = !reference || (reference.reference.kind === "work_order" && hint === "experience") ? hint : null;
      if (ongoing) {
        if (readOnly || disconnected || disabledReason) { setNotice("请恢复连接或当前会话权限后再核对关注和经验。原句已保留。"); return PREVIEW_ONLY; }
        setResponsibility({ kind: ongoing, text, draftKey, complete });
        return PREVIEW_ONLY;
      }
      const semantic = conversationIntent(text, { source: "owner", reference: reference ? "explicit" : "none", entry: reference?.reference.kind === "work_order" ? "existing" : "new" });
      // The shared rule preserves explicit local commands; ambiguous wording and
      // conversational follow-ups get a model explanation before any action UI.
      const context = reference ? "reference" : recentDialogueContext(dialogue.data?.items ?? []).length ? "selectable" : "independent";
      if (preferIntentModel(text, semantic, context)) return await answer(text, complete);
      if (semantic.kind === "clarify" && semantic.reason === "target" && referencedFact(text)) {
        const resolved = conversationIntent(text, { source: "owner", reference: "explicit" });
        if (resolved.kind === "fact") return await route(text, complete, resolved);
      }
      if (semantic.kind === "fact" || semantic.kind === "control") return await route(text, complete, semantic);
      if (semantic.kind === "answer" && declinedConfigEdit(text)) {
        setNotice("这次不修改设置。已有待批方案请在原预览中另行拒绝。");
        complete();
        return PREVIEW_ONLY;
      }
      if (semantic.kind === "answer" && semantic.restrictions?.length && /^(?:本轮|这轮)?(?:暂时|先)?(?:不改|别改|不要取消|别恢复)[。！!]?$/u.test(text.trim())) {
        setNotice("好的，这次不做变更。已有的执行和待批准事项保持原状态。");
        complete();
        return PREVIEW_ONLY;
      }
      if (semantic.kind === "proposal") {
        const storage = planPreviewKey(dot, text, reference?.reference);
        const requestId = readDialogueDraft(storage) || crypto.randomUUID();
        setProposal({ draftKey, requestId, text, complete, reference });
        return PREVIEW_ONLY;
      }
      if (semantic.kind === "config") {
        if (semantic.intent === "follow-up" || requestedConfigChange(text)?.field === "patrolIntervalMin") {
          if (reference?.reference.kind === "work_order") return await route(text, complete, semantic);
          setNotice("请在原设置预览中核对读回和恢复。涉及特定助手的巡检或授权时，请引用对应事项，再核对本版授权与回执。");
          return PREVIEW_ONLY;
        }
        if (semantic.intent === "declined") { setNotice("本轮不修改配置。原句已保留；已有待批准方案请在原预览中拒绝。"); return PREVIEW_ONLY; }
        setConfig({ kind: semantic.intent === "help" ? "help" : "edit", text }); return PREVIEW_ONLY;
      }
      if (semantic.kind === "clarify") {
        setNotice(semantic.explanation ?? "请明确本次要操作的对象和范围。原句已保留，尚未执行。");
        return PREVIEW_ONLY;
      }
      return await answer(text, complete);
    } catch (cause) { setError(cause); return PREVIEW_ONLY; }
  };
  return <>
    <ConversationPlans key={"plans:" + draftKey} dot={dot} proposal={proposal?.draftKey === draftKey ? proposal : null} disabledReason={disabledReason || (disconnected ? "连接已中断，请恢复后重新核对计划。" : null)} created={() => setProposal(null)}
        legacy={value => { setLegacyProposal(value); setProposal(null); }} />
    <div className="dialogue-assistance">
      {responsibility?.draftKey === draftKey && <LazyResponsibilityCard key={JSON.stringify([draftKey, responsibility.kind, responsibility.text])} dot={dot} kind={responsibility.kind} text={responsibility.text}
        task={reference?.reference.kind === "work_order" ? { kind: "task", workOrderId: reference.reference.id, revision: reference.reference.revision } : undefined}
        onClose={() => setResponsibility(null)} onDone={message => { responsibility.complete(); setNotice(message); }} />}
      {choose && <fieldset><legend>选择本次原句要核对的事项</legend><p>{choose.text}</p>{choose.items.map(item => <Button key={item.id} viewOnly size="sm" onClick={() => { void route(choose.text, choose.complete, choose.semantic, item).catch(setError); }}>{item.managed.goalTitle} · {item.title} · {item.id} · {new Date(item.updatedAt).toLocaleString()}</Button>)}{!choose.items.length && <p>未找到有权查看的候选。可到高级任务详情核对。</p>}</fieldset>}
      {billing && <div className="notice dialogue-billing"><p>核对本轮要发送的内容：只附明确选择的引用、问答、资料和项目经验。回答在本机保留 24 小时。</p><p>{billing.text}</p>
        <p>会用当前范围内本人确认的偏好和限制辅助回答，不能授予执行权限。</p>
        {billing.reference?.reference.kind === "work_order" ? <p>经验范围跟随所引用的任务与版本。</p> : billing.experienceProjects.length > 0 ? <details><summary>选择本次项目经验范围（可选）</summary><label>本次项目<select aria-label="本次回答的经验项目" value={billing.experienceProjectId ?? ""} disabled={checkingBill || send.isPending} onChange={event => {
          ++revision.current; setBilling(current => current ? { ...current, experienceProjectId: event.target.value || undefined } : null);
        }}><option value="">不附加项目经验</option>{billing.experienceProjects.map(project => <option key={project.id} value={project.id} disabled={project.unavailable}>{project.name} · {project.id}{project.unavailable ? "（暂不可用）" : ""}</option>)}</select></label></details> : null}
        {dialogue.data?.model.confirmationRequired !== false && <p>将消耗当前 Dot 大脑用量，本轮需确认后回答。</p>}
        {billing.reference ? <p>本轮仅附明确引用 · {billing.reference.title}；不附带其他问答。</p> : billing.material === undefined && <DialogueContextReview items={billing.context} selected={billing.contextIds} disabled={send.isPending} onChange={contextIds => {
          ++revision.current;
          setBilling(current => current ? { ...current, contextIds } : null);
        }} />}
        {!billing.reference && <MaterialExcerpt value={billing.material} disabled={send.isPending || checkingBill} onChange={material => {
          ++revision.current;
          setBilling(current => current ? { ...current, material, contextIds: [] } : null);
        }} />}
        {checkingBill && <p role="status">正在核对上文与模型。更改选择或放弃会撤销本次确认。</p>}
        <Button disabled={checkingBill || send.isPending || !!disabledReason || disconnected || (billing.material !== undefined && !billing.material.trim())} onClick={() => { void answer(billing.text, billing.complete, true, billing.reference,billing.modelRevision,billing.contextIds,billing.context,billing.experienceProjectId,billing.experienceProjects,billing.material).catch(setError); }}>{billing.material !== undefined ? "确认节选并发送" : "确认本轮内容并发送"}</Button><Button viewOnly disabled={send.isPending} onClick={() => { ++revision.current; setBilling(null); }}>放弃</Button></div>}
      {config?.kind === "help" && (settingsHelpTopic(config.text) === "builtin-agent" ? <MainConsoleSettingsHelp topic="builtin-agent" /> : <div className="notice"><p>可以直接查看对应设置；询问配置方法不需要任务。具体字段可在设置搜索中继续定位。</p><a className="link" href={/QQ/iu.test(config.text)?links.settings("private-bots","qq"):/Telegram/iu.test(config.text)?links.settings("private-bots","telegram"):/Codex|Claude|外部智能体/iu.test(config.text)?links.settings("runtimes"):links.settings("general")}>打开对应设置</a></div>)}
      {config?.kind === "edit" && <MainConsoleConfigDraft key={config.text} text={config.text} />}
      {dialogue.data && !dialogue.data.model.available && <p className="small muted">{dialogue.data.model.reason ?? "当前模型不能进行受限回答。"}仍可查看已有事实和本地设置帮助。</p>}
    </div>
    <Composer key={draftKey} placeholder="想聊什么，或者需要我做什么？" initialText={readDialogueDraft(draftKey)}
      onDraftChange={(value, submitted) => { if (submitted !== undefined && readDialogueDraft(draftKey) !== submitted) return; saveDialogueDraft(draftKey, value); if (submitted === undefined) { ++revision.current; setChoose(null); setBilling(null); } }}
      disabledReason={disabledReason} onSend={submit} pending={send.isPending || checkingBill} error={error}
      controls={<>{!reference && <Button viewOnly size="sm" variant="ghost" icon={reviewContext ? "check" : "plus"} className="chat-attach" aria-pressed={reviewContext} disabled={send.isPending || checkingBill || !!disabledReason || disconnected} onClick={() => { ++revision.current; setBilling(null); setReviewContext(value => !value); }}>{reviewContext ? "已选：核对附加内容" : "附加资料或上下文"}</Button>}{reference ? <span className="dialogue-reference"><span title={reference.title}>回复 · {reference.title}</span><button type="button" aria-label="移除引用，恢复普通草稿" onClick={() => { ++revision.current; setChoose(null); setBilling(null); onReferenceChange(null); }}>×</button><small>更新于 {new Date(reference.updatedAt).toLocaleString()}</small></span> : null}</>}
      hint={<>{notice && <span role="status">{notice}<br /></span>}{dialogueUsageHint(dialogue.data?.model, dot.brain.kind)}</>} />
    {legacyProposal?.draftKey === draftKey && <GoalEditor owner={dot.role === "chief" ? "" : dot.id} scope={null} origin={{ dotId: dot.id, sessionId: dot.currentSessionId }} request={legacyProposal.text} close={() => setLegacyProposal(null)} onSaved={() => { legacyProposal.complete(); setLegacyProposal(null); }} />}
    {request && <LazyGoalAction {...request} orders={currentGroup.data?.items ?? request.orders} current={currentGroup.data?.items.find(item=>item.id===request.current.id) ?? request.current} origin={{ dotId: dot.id, sessionId: dot.currentSessionId }} close={() => setRequest(null)} done={(message) => { request.request.complete?.(); setRequest(null); setNotice(message); }} />}
  </>;
}
