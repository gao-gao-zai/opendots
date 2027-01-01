// SPDX-License-Identifier: GPL-3.0-or-later
import { useMutation } from "@tanstack/react-query";
import type { Dot } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { useActivityDisconnected } from "../../api/activity.ts";
import { Button } from "../../components/Button.tsx";
import { Markdown } from "../../components/Markdown.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { ReadOnlyError, useReadOnly } from "../../lib/readOnly.ts";
import { dialogueKey, dialogueOrigin, dialoguePath, useDialogue, type ConversationPlanChoice, type DialogueItem, type ReplyReference } from "./dialogue.ts";
import { ConversationGuidance } from "./ConversationGuidance.tsx";
const stateText = { queued: "排队中", answering: "正在回答", answered: "已回答", failed: "回答失败", cancelled: "已撤回，未开始回答" };
export function RestrictedDialogue({ dot, onReference, onProposal, disabledReason }: { dot: Dot; onReference:(reference:ReplyReference)=>void; onProposal?:(choice:ConversationPlanChoice)=>void; disabledReason?:string|null }) {
  const { api, queryClient } = useServices();
  const readOnly = useReadOnly();
  const disconnected = useActivityDisconnected();
  const dialogue = useDialogue(dot, true);
  const cancel = useMutation({ mutationFn: async (id: string) => {
    if (readOnly) throw new ReadOnlyError();
    return api.post<DialogueItem>(`${dialoguePath(dot.id)}/${encodeURIComponent(id)}/cancel`, dialogueOrigin(dot));
  }, onSuccess: () => { void queryClient.invalidateQueries({ queryKey: dialogueKey(dot) }); } });
  return <section className="restricted-dialogue" aria-label="本次普通对话">
    <ErrorBox error={dialogue.error ?? cancel.error} />
    {dialogue.data?.items.map(item => <article key={item.id} className="dialogue-item">
      <div className="cv-user">{item.reference && <div className="small muted">回复 · 引用的材料</div>}{item.text}</div>
      {!!item.contextIds?.length && <p className="small muted">本轮附带 {item.contextIds.length} 条已确认问答，只使用各条可见内容。</p>}
      <div className={item.state === "answered" ? "sr-only" : "dialogue-status"} role="status">{item.state === "queued" ? `排队中 · 第 ${(dialogue.data?.items.filter(row=>row.state === "queued").findIndex(row=>row.id===item.id) ?? 0)+1} 条` : stateText[item.state] ?? "状态待核实"}{item.state === "queued" && <Button size="sm" disabled={cancel.isPending} onClick={() => cancel.mutate(item.id)}>撤回这条消息</Button>}</div>
      {item.answer && <div className="cv-dot"><div className="cv-dot-body"><Markdown text={item.answer} /></div><Button viewOnly variant="ghost" icon="message" className="quote-response" size="sm" onClick={()=>onReference({reference:{kind:"reply",id:item.id},title:item.answer!.slice(0,60),updatedAt:item.updatedAt})}>引用回复</Button></div>}
      {item.state === "answered" && item.answer && item.suggestion && <ConversationGuidance key={item.id + ":" + item.updatedAt} dotId={dot.id} itemId={item.id} original={item.text} suggestion={item.suggestion}
        blocked={disconnected ? "连接已中断，请恢复后重新核对建议。" : readOnly ? "当前只读，请恢复本人操作权限后再核对建议。" : disabledReason} onProposal={onProposal} />}
      {item.error && <p className="notice danger">{item.error}</p>}
      {item.state === "answering" && <p className="small muted">已开始回答。可继续输入其他问题；撤回仅适用于尚未开始的消息。</p>}
    </article>)}
  </section>;
}
