// SPDX-License-Identifier: GPL-3.0-or-later
// This history reader never needs the task index. Selecting a task is an explicit read.
import { useMemo, useState } from "react";
import type { WorkOrder } from "@opendots/contracts";
import { flattenPages, useDotMessages } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { Markdown } from "../../components/Markdown.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { buildTranscript } from "../../lib/piMessage.ts";
import { buildThread } from "./thread.ts";
import type { ReplyReference } from "./dialogue.ts";
export function DialogueHistory({dotId,sessionId,nonce,onReference}:{dotId:string;sessionId:string;nonce:string|null;onReference:(value:ReplyReference)=>void}) {
  const {api}=useServices();
  const messages=useDotMessages(dotId,sessionId);
  const [error,setError]=useState<unknown>(null);
  const blocks=useMemo(()=>buildThread(buildTranscript(flattenPages(messages.data)),nonce),[messages.data,nonce]);
  const visible=blocks.filter(block=>block.type==='dot'||block.type==='user'||block.type==='report');
  const chooseTask=async(id:string)=>{
    try {
      const order=await api.get<WorkOrder>(`/work-orders/${encodeURIComponent(id)}`);
      if(!order.managed||order.managed.supersededBy)throw new Error("该事项已变化，不能沿用旧引用。请核对详情。");
      onReference({reference:{kind:"work_order",id:order.id,revision:order.managed.revision},title:order.title,updatedAt:order.updatedAt});
    } catch(cause){setError(cause);}
  };
  if(messages.isPending)return <Loading/>;
  if(messages.error)return <ErrorBox error={messages.error}/>;
  if(!visible.length)return null;
  return <section className="dialogue-history" aria-label="当前会话的历史材料">
    <p className="small muted">原会话历史 · 查看与引用不会执行操作。引用仅传递所选材料。</p>
    <ErrorBox error={error}/>
    {visible.map(block=>{
      if(block.type!=="dot"&&block.type!=="user"&&block.type!=="report")return null;
      const text=block.type==="dot"?block.text:block.item.text;
      const task=block.type==="report"?block.item.attrs.work_order:undefined;
      const ordinal=Number(block.key.split("-")[0]);
      return <article key={block.key} className={block.type==="user"?"cv-user":"cv-dot"}>
        <div className="cv-dot-body"><Markdown text={text}/></div>
        <p className="small muted">来源：{block.type==="user"?"本人历史消息":block.type==="dot"?"Dot 历史回复":"进度或结果报告"} · {new Date(block.at).toLocaleString()}</p>
        {block.type === "dot" && !block.excluded&&Number.isSafeInteger(ordinal)&&<Button viewOnly size="sm" onClick={()=>onReference({reference:{kind:"message",sessionId,ordinal},title:text.slice(0,60),updatedAt:block.at})}>引用这条消息</Button>}
        {task&&<Button viewOnly size="sm" onClick={()=>{void chooseTask(task);}}>引用当前事项</Button>}
      </article>;
    })}
  </section>;
}
