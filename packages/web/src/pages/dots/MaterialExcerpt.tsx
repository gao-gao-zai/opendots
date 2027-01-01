// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";

export async function readExcerpt(file: File) {
  if (file.size > 32_000 || !/\.(?:txt|md|csv|log)$/iu.test(file.name)) throw Error();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  if (!text.trim() || text.length > 8000 || /\p{Cc}/u.test(text.replace(/[\t\r\n]/gu, ""))) throw Error();
  return text;
}

/** Only mounted at the review step. No file path, name or draft is sent or saved. */
export function MaterialExcerpt({ value, onChange, disabled }: {
  value?: string; onChange: (value?: string) => void; disabled: boolean;
}) {
  const [error, setError] = useState(false);
  const current = useRef(0);
  useEffect(() => () => { ++current.current; }, []);
  if (value === undefined) return <button className="link" type="button" disabled={disabled} onClick={() => {
    setError(false); onChange("");
  }}>附一段文字或文本附件（替换已选上文）</button>;
  return <fieldset disabled={disabled}>
    <legend>本次回答的文字材料</legend>
    <p>仅向当前模型发送下方文字，不附文件名。请先删去隐私信息。回答可能引用材料，随问答保留 24 小时。</p>
    <label>读取本地 UTF-8 文本（最多 8,000 字）
      <input type="file" accept=".txt,.md,.csv,.log" onChange={async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        event.target.value = "";
        const ticket = ++current.current;
        onChange(""); setError(false);
        try {
          const text = await readExcerpt(file);
          if (ticket === current.current) onChange(text);
        } catch { if (ticket === current.current) setError(true); }
      }} />
    </label>
    {error && <p role="alert">无法读取，请选用较短的纯文本文件，或直接粘贴节选。</p>}
    <label>核对或粘贴文字（{value.length}/8000）
      <textarea rows={5} value={value} maxLength={8000} onChange={event => {
        ++current.current; setError(false); onChange(event.target.value);
      }} />
    </label>
    <button type="button" className="link" onClick={() => { ++current.current; onChange(); }}>移除材料</button>
  </fieldset>;
}
