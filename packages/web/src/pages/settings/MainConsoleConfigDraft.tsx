// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from "react";
import { ConfigEdit, configDraftFromText, type ImportApplied, type ImportPreview } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { TextArea, TextField } from "../../components/fields.tsx";
import { links } from "../../lib/router.ts";
import { useReadOnly } from "../../lib/readOnly.ts";
import { ImportedDifference } from "./AgentDrafts.tsx";
/** Values and prior values remain local to this explicit preview. Never send receipts back to a model. */
export function MainConsoleConfigDraft({ draft, text }: { draft?: ConfigEdit; text?: string }) {
  const { api } = useServices();
  const readOnly = useReadOnly();
  const initial = draft ? ConfigEdit.safeParse(draft).data : configDraftFromText(text ?? "");
  const [raw, setRaw] = useState(initial ? JSON.stringify(initial, null, 2) : "");
  const [item, setItem] = useState<ImportPreview>();
  const [saved, setSaved] = useState<ImportApplied>();
  const [passphrase, setPassphrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if (!item) return;
    const timer = setTimeout(() => { setItem(undefined); setPassphrase(""); setNotice("预览已过期，请重新核对。"); }, Math.max(0, item.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [item]);
  async function send(action: "preview" | "apply" | "restore") {
    if (busy || readOnly) return;
    setBusy(true); setNotice("");
    try {
      if (action === "preview") {
        const edit = configDraftFromText(raw);
        if (!edit) { setNotice("请填写公开字段目录支持的单项 JSON。方案不能含凭据、命令或批准。"); return; }
        setSaved(undefined);
        setItem(await api.post<ImportPreview>("/config-changes/import", { action, edit }));
      } else if (action === "restore" && saved) {
        setItem(await api.post<ImportPreview>("/config-changes/import", { action, id: saved.id, digest: saved.digest }));
        setSaved(undefined);
      } else if (action === "apply" && item) {
        const result = await api.post<ImportApplied>("/config-changes/import", { action, id: item.id, digest: item.digest, passphrase });
        setItem(undefined); setSaved(result);
        setNotice(result.verified ? "已保存并读回一致。尚未观察后续运行是否采用。" : "已收到保存回执，但读回未核实，请先核对当前设置。");
      }
    } catch (error) {
      setItem(undefined); setSaved(undefined);
      setNotice((error instanceof Error ? error.message : "未能确认结果") + "。请先核对当前配置，避免重复操作。");
    } finally { setPassphrase(""); setBusy(false); }
  }
  return <div className="notice set-stack">
    <p>配置草案无需任务。一次预览一项，只有本人单独批准才会保存。模型、凭据等需整体校验的对象请使用<a href={links.settings("runtimes", "rt:builtin")}>原专用表单</a>，机器人方案在<a href={links.settings("private-bots")}>私用机器人</a>导入。</p>
    {!item && !saved && <><TextArea label="配置草案（单项 JSON）" value={raw} onChange={setRaw} rows={4} mono />
      <Button disabled={busy || !raw.trim()} onClick={() => void send("preview")}>核对方案差异</Button></>}
    {item && <><ImportedDifference item={item}/><TextField label="本人核验密钥库口令" type="password" autoComplete="new-password" value={passphrase} onChange={setPassphrase}/>
      <Button disabled={busy || !passphrase || Date.now() >= item.expires} onClick={() => void send("apply")}>本人批准并应用这一项</Button>
      <Button disabled={busy} onClick={() => { setItem(undefined); setPassphrase(""); }}>放弃本次预览</Button></>}
    {saved && <><p>操作编号 <code>{saved.commandId}</code></p>{saved.canRestore && <Button disabled={busy} onClick={() => void send("restore")}>重新核对恢复差异</Button>}
      {saved.verified && !saved.canRestore && <p>原值无法通过单项导入恢复，请在原设置表单中核对。</p>}</>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}
