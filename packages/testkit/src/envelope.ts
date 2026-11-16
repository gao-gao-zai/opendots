// SPDX-License-Identifier: GPL-3.0-or-later
// 读信封（m1-spec 3.3、D-135）：把一批投递、或者包着信封的工具结果拆成一项一项，场景里断言"谁说的、什么种类、带什么属性"用。
// 格式照 core/src/envelope.ts 的 renderItem：`<<od:<nonce>:item source=<来源> kind=<种类> k=v …>>\n<正文>`，
// 一项的正文到下一个同一 nonce 的标记（下一项或 `<<od:<nonce>:end>>`）为止。source 不是 user 的正文里 `<<od:` 已经转义，不会截错。

export interface EnvelopeItem {
  nonce: string;
  source: string;
  kind: string;
  attrs: Record<string, string>;
  text: string;
}

const HEADER = /<<od:([A-Za-z0-9]+):item source=([^\s>]+) kind=([^\s>]+)((?: [^\s=>]+=[^\s>]*)*)>>\n?/g;

/** 拆出文字里所有的信封项（按出现的顺序）。 */
export function envelopeItems(text: string): EnvelopeItem[] {
  const heads: { nonce: string; source: string; kind: string; attrs: Record<string, string>; start: number; bodyStart: number }[] = [];
  for (const m of text.matchAll(HEADER)) {
    const attrs: Record<string, string> = {};
    for (const kv of (m[4] ?? "").trim().split(" ").filter(Boolean)) {
      const i = kv.indexOf("=");
      attrs[kv.slice(0, i)] = kv.slice(i + 1);
    }
    heads.push({ nonce: m[1]!, source: m[2]!, kind: m[3]!, attrs, start: m.index, bodyStart: m.index + m[0].length });
  }
  return heads.map((h, i) => {
    const next = heads.slice(i + 1).find((x) => x.nonce === h.nonce)?.start ?? text.length;
    const end = text.indexOf(`<<od:${h.nonce}:end>>`, h.bodyStart);
    const stop = end >= 0 && end < next ? end : next;
    return { nonce: h.nonce, source: h.source, kind: h.kind, attrs: h.attrs, text: text.slice(h.bodyStart, stop).replace(/\n$/, "") };
  });
}
