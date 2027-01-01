// SPDX-License-Identifier: GPL-3.0-or-later
import type { DialogueItem } from "./dialogue.ts";

/** A per-turn review. The selected IDs and visible contents are frozen before
 * submission; the server rechecks their browser, Dot and session scope. */
export function DialogueContextReview({ items, selected, disabled, onChange }: {
  items: DialogueItem[]; selected: string[]; disabled: boolean; onChange: (ids: string[]) => void;
}) {
  if (!items.length) return <p>没有可附带的已完成普通问答，本次只发送当前问题。</p>;
  return <fieldset className="dialogue-context-review" disabled={disabled}>
    <legend>本次附带的问答 · 已选 {selected.length}/3 条</legend>
    <p>只选本浏览器当前 Dot、当前会话的已完成问答。每条仅附其可见问题和回答，不展开更早上下文。可全部取消，仅发送本条。</p>
    {items.map((item, index) => <div key={item.id}>
      <label><input type="checkbox" checked={selected.includes(item.id)} onChange={event => onChange(items.filter(row => row.id === item.id ? event.target.checked : selected.includes(row.id)).map(row => row.id))} />附带第 {index + 1} 条 · {item.text}</label>
      <details><summary>核对这条问答全文 · {new Date(item.createdAt).toLocaleString()}</summary><p className="msg-text">问题 · {item.text}</p><p className="msg-text">回答 · {item.answer}</p></details>
    </div>)}
  </fieldset>;
}
