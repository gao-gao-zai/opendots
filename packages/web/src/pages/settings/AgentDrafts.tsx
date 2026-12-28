// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from "react";
import { ConfigEdit, ConfigField, displayConfigValue, type ConfigValue, type DraftDestination, type DraftWindow, type ImportPreview } from "@opendots/contracts";
import { ApiRequestError } from "../../api/client.ts";
import { useServices } from "../../api/services.ts";
import { useApiTokens } from "../../api/tokens.ts";
import { Button } from "../../components/Button.tsx";
import { SelectField, TextArea, TextField } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { links } from "../../lib/router.ts";

const receivePath = "/config-changes/receive";
const importPath = "/config-changes/import";
type ReceiverProps = { destination: DraftDestination; onReceive: (text: string) => void };

function Receiver({ destination, onReceive }: ReceiverProps) {
  const { api } = useServices();
  const clients = useApiTokens();
  const [token, select] = useState("");
  const [pending, set] = useState<DraftWindow>();
  const [busy, lock] = useState(false);
  const [notice, report] = useState("");
  const options = (clients.data?.items ?? []).filter(t => t.claimedAt && !t.revokedAt && !t.expired && t.scope !== "read")
    .map(t => ({ value: t.id, label: t.name + " · " + t.id }));
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => { set(undefined); report("接收已过期。"); }, Math.max(0, pending.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [pending]);

  async function send(action: "open" | "take" | "cancel") {
    if (busy) return;
    lock(true);
    report("");
    try {
      const result = await api.post<DraftWindow>(receivePath, action === "open" ?
        { action, tokenId: token, destination } : { action, id: pending?.id });
      if (action === "open") set(result);
      else if (action === "cancel") { set(undefined); report("已取消本次接收。"); }
      else if (result.draft) {
        set(undefined);
        onReceive(JSON.stringify(result.draft, null, 2));
        report("已填入方案，请核对来源和内容。尚未应用。");
      } else report("还没收到方案。请确认客户端已提交。");
    } catch (e) {
      if (action !== "open" && e instanceof ApiRequestError && [400, 401, 403].includes(e.status)) set(undefined);
      report(e instanceof Error ? e.message : "接收失败，请检查客户端和有效期。");
    } finally { lock(false); }
  }
  return <div className="set-stack">
    <p>仅允许选定客户端在三分钟内提交一份方案。接收不授予查询或写入权限，离开页面后，可在同一浏览器重新选择该客户端和类别，取回剩余时间内的方案。</p>
    {!pending ? <>
      <SelectField label="接收来源" value={token} onChange={select}
        options={[{ value: "", label: "选择已领取操作或管理令牌的客户端" }, ...options]} />
      {!options.length && <p>没有可选客户端时，可直接粘贴方案，无需创建令牌。</p>}
      <Button disabled={busy || !options.some(o => o.value === token)} onClick={() => send("open")}>允许接收一份方案</Button>
    </> : <>
      <p>仅接收 {options.find(o => o.value === token)?.label ?? token} 提交的{destination === "settings" ? "配置" : destination}方案，
        有效至 {new Date(pending.expires).toLocaleTimeString()}。客户端调用 <code>opendots_config_draft</code> 或提交到 <code>POST /api/v1/config-drafts</code>。</p>
      <Button disabled={busy} onClick={() => send("take")}>取回方案并替换输入</Button>
      <Button disabled={busy} onClick={() => send("cancel")}>取消接收</Button>
    </>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}

export function ReceiveAgentDraft(props: ReceiverProps) {
  const [show, expand] = useState(false);
  return show ? <Receiver key={props.destination} {...props} /> :
    <Button size="sm" onClick={() => expand(true)}>从已授权客户端接收</Button>;
}

export function parseConfigEdit(raw: string) {
  if (raw.length > 16_000) return;
  try { return ConfigEdit.safeParse(JSON.parse(raw)).data; } catch { return; }
}

function showValue(field: string, value: ConfigValue) {
  const global = ConfigField.safeParse(field);
  if (global.success) return displayConfigValue(global.data, value);
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  return JSON.stringify(value);
}

export function ImportedDifference({ item }: { item: ImportPreview }) {
  return <div className="set-stack">
    <p><strong>{item.label}</strong> · <code>{item.field}</code></p>
    <p>目标 <bdi>{item.targetLabel}</bdi> {item.target && <code>{item.target}</code>}</p>
    <p style={{ overflowWrap: "anywhere" }}>原值 <bdi>{showValue(item.field, item.before)}</bdi></p>
    <p style={{ overflowWrap: "anywhere" }}>新值 <bdi>{showValue(item.field, item.after)}</bdi></p>
    <p>{item.impact}</p>
    <p className="muted">仅此次差异，有效至 {new Date(item.expires).toLocaleTimeString()}。预览新方案将废止本浏览器的上一次导入预览。</p>
  </div>;
}

function ImportEditor() {
  const { api } = useServices();
  const [raw, setRaw] = useState("");
  const [item, preview] = useState<ImportPreview>();
  const [passphrase, verify] = useState("");
  const [busy, lock] = useState(false);
  const [notice, report] = useState("");
  useEffect(() => {
    if (!item) return;
    const timer = setTimeout(() => { verify(""); preview(undefined); report("预览已过期，请重新核对。"); },
      Math.max(0, item.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [item]);
  function edit(text: string) {
    setRaw(text); preview(undefined); verify(""); report("");
  }
  async function submit() {
    if (busy) return;
    lock(true); report(""); verify("");
    try {
      if (!item) {
        const change = parseConfigEdit(raw);
        if (!change) { report("请输入单个受支持的 JSON 对象，检查字段、目标和取值。不得夹带凭据、命令或批准。"); return; }
        preview(await api.post<ImportPreview>(importPath, { action: "preview", edit: change }));
      } else {
        const saved = await api.post<{ commandId: string }>(importPath, { action: "apply", id: item.id, digest: item.digest, passphrase });
        edit("");
        report("已保存。操作编号 " + saved.commandId + "。后续运行是否采用，请在对应设置或任务中核对。");
      }
    } catch (e) {
      preview(undefined);
      report((e instanceof Error ? e.message : "未能确认结果。") + (item ? " 请先核对当前配置，避免重复操作。" : ""));
    } finally { lock(false); }
  }
  return <div className="set-stack">
    <p>一次核对一个字段。应用前需在主控启用密钥库口令。方案不能包含口令、令牌或密钥。机器人方案请到<a href={links.settings("private-bots")}>私用机器人</a>导入。</p>
    {!busy && !item && <>
      <ReceiveAgentDraft destination="settings" onReceive={edit} />
      <TextArea label="外部 Agent 的 JSON 方案" value={raw} onChange={edit} rows={4} mono
        placeholder={'{"field":"notify.budget","value":true}'} />
    </>}
    {item && <>
      <ImportedDifference item={item} />
      <TextField label="本人核验密钥库口令" type="password" autoComplete="new-password" value={passphrase} onChange={verify} />
      <Button disabled={busy} onClick={() => edit(raw)}>返回修改方案</Button>
    </>}
    <Button disabled={busy || (item ? !passphrase || Date.now() >= item.expires : !raw.trim())}
      onClick={submit}>{item ? "本人批准并应用这一项" : "核对方案差异"}</Button>
    {notice && <p role="status">{notice}</p>}
  </div>;
}

export function ImportAgentDraft() {
  const [show, expand] = useState(false);
  return <Section title="外部 Agent 方案" desc="无需交出主控登录信息。导入后先比较新旧值，本人核验后才写入。">
    {show ? <ImportEditor /> : <Button onClick={() => expand(true)}>接收或粘贴方案</Button>}
  </Section>;
}
