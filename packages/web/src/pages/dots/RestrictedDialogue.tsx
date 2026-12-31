// SPDX-License-Identifier: GPL-3.0-or-later
import { useMutation } from "@tanstack/react-query";
import type { Dot } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { Markdown } from "../../components/Markdown.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { ReadOnlyError, useReadOnly } from "../../lib/readOnly.ts";
import { dialogueKey, dialogueOrigin, dialoguePath, useDialogue, type DialogueItem, type ReplyReference } from "./dialogue.ts";
const stateText = { queued: "排队中", answering: "正在回答", answered: "已回答", failed: "回答失败", cancelled: "已撤回，未开始回答" };
export function RestrictedDialogue({ dot, onReference }: { dot: Dot; onReference:(reference:ReplyReference)=>void }) {
  const { api, queryClient } = useServices();
  const readOnly = useReadOnly();
  const dialogue = useDialogue(dot, true);
  const cancel = useMutation({ mutationFn: async (id: string) => {
    if (readOnly) throw new ReadOnlyError();
    return api.post<DialogueItem>(`${dialoguePath(dot.id)}/${encodeURIComponent(id)}/cancel`, dialogueOrigin(dot));
  }, onSuccess: () => { void queryClient.invalidateQueries({ queryKey: dialogueKey(dot) }); } });
  return <section className="restricted-dialogue" aria-label="本次普通对话">
    <ErrorBox error={dialogue.error ?? cancel.error} />
    {dialogue.data?.items.map(item => <article key={item.id} className="dialogue-item">
      <div className="cv-user">{item.reference && <div className="small muted">回复 · 引用的材料</div>}{item.text}</div>
      <div className="dialogue-status" role="status">{item.state === "queued" ? `排队中 · 第 ${(dialogue.data?.items.filter(row=>row.state === "queued").findIndex(row=>row.id===item.id) ?? 0)+1} 条` : stateText[item.state] ?? "状态待核实"}{item.state === "queued" && <Button size="sm" disabled={cancel.isPending} onClick={() => cancel.mutate(item.id)}>撤回这条消息</Button>}</div>
      {item.answer && <div className="cv-dot"><div className="cv-dot-body"><Markdown text={item.answer} /></div><Button viewOnly size="sm" onClick={()=>onReference({reference:{kind:"reply",id:item.id},title:item.answer!.slice(0,60),updatedAt:item.updatedAt})}>引用回复</Button></div>}
      {item.error && <p className="notice danger">{item.error}</p>}
      {item.state === "answering" && <p className="small muted">已开始回答。可继续输入其他问题；撤回仅适用于尚未开始的消息。</p>}
    </article>)}
  </section>;
}
