// SPDX-License-Identifier: GPL-3.0-or-later
import { BOT_MENU, type BotView, type BotPlatform, type BotChange } from "@opendots/contracts";
import { useEffect, useState } from "react";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { CheckField, SelectField, TextArea, TextField } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { BotDraftImport } from "./BotDraftImport.tsx";

const menu = Object.entries(BOT_MENU).map(([cmd, desc]) => "/" + cmd + " — " + desc).join("\n");
const receipt = { sent: "平台已接受，用户是否看到仍未知", unknown: "送达待确认，未重发", expired: "窗口已过期", rejected: "平台拒绝" };

function Configuration({ view, save, busy, clearVerification }: {
  view: BotView; save: (change: BotChange) => void; busy: boolean; clearVerification: () => void;
}) {
  const tg = view.platform === "telegram";
  const [botId, id] = useState(view.botId);
  const [credential, key] = useState("");
  const [allow, selected] = useState(view.allow);
  const [defaultDot, choose] = useState(view.defaultDot);
  const [features, set] = useState(view.features);
  const [disclose, agree] = useState(false);
  const [expectedVersion, version] = useState(view.configVersion);
  const [imported, importedDraft] = useState(false);
  const dots = view.dots.filter(d => allow.includes(d.id));
  const platform = tg ? "Telegram" : "QQ";
  return <><BotDraftImport view={view} busy={busy} clearSensitive={() => { key(""); agree(false); clearVerification(); }} apply={preview => {
    id(preview.after.botId); selected(preview.after.allow); choose(preview.after.defaultDot); set(preview.after.features);
    version(preview.expectedVersion); importedDraft(true);
  }} /><Section title="连接与授权" desc={tg ? "使用 Bot API 长轮询，同一令牌请勿启用 Webhook 或其他轮询服务。" :
    "使用 QQ 官方 WebSocket 网关。先在开放平台为应用开通 C2C 私聊事件，按实际审核权限勾选功能。"}>
    <div className="set-stack">
      {imported && <p>方案已填入，尚未保存。请核对下方各项并重新同意披露；需要凭据时只在此填写。配置若已变化，保存会被拒绝，请刷新后重新预览。</p>}
      <TextField label={tg ? "机器人数字 ID（令牌冒号前的数字）" : "AppID"} value={botId} onChange={id} />
      <TextField label={tg ? "Bot Token" : "AppSecret"} type="password" autoComplete="new-password" value={credential} onChange={key}
        hint={view.configured && botId === view.botId ? "留空沿用。填写新凭据会清除绑定，旧令牌需在平台撤销。" : "只保存在主控密钥库。"} />
      <strong>允许本人私聊操作的 Dot</strong>
      {!view.dots.length && <p>请先创建一个 Dot。</p>}
      {view.dots.map(d => <CheckField key={d.id} label={d.name + " · " + d.id} checked={allow.includes(d.id)}
        onChange={on => {
          selected(on ? [...allow, d.id] : allow.filter(i => i !== d.id));
          if (!on && d.id === defaultDot) choose("");
        }} />)}
      <SelectField label="新会话默认 Dot" value={defaultDot} onChange={choose}
        options={[{ label: "请选择", value: "" }, ...dots.map(d => ({ label: d.name + " · " + d.id, value: d.id }))]} />
      {!tg && <>
        <CheckField label="已开通原生 Markdown" checked={features.markdown} onChange={on => set({ ...features, markdown: on })} />
        <TextField label="已审核的 Markdown 模板 ID（可选）" hint="优先使用模板，正文参数名为 body。" value={features.template}
          onChange={template => set({ ...features, template })} />
      </>}
      <CheckField label={tg ? "内联按钮" : "已开通键盘与回调（需 Markdown 或模板）"} checked={features.buttons}
        onChange={buttons => set({ ...features, buttons })} />
      <CheckField label={tg ? "发送短时草稿，随后保留正式消息" : "已开通 C2C 流式回复（需原生 Markdown）"}
        checked={features.stream} onChange={stream => set({ ...features, stream })} />
      <CheckField label={"我同意将私聊指令、必要的任务摘要和审批信息发送到 " + platform} checked={disclose} onChange={agree}
        hint="仅限本人一对一私聊。不发送附件。解绑会停发并废止原有操作，无法删除平台已收到的内容。" />
      <div><Button variant="primary" disabled={busy || !disclose || !botId || (!credential && (!view.configured || botId !== view.botId)) ||
          (!tg && !features.markdown && (features.stream || (features.buttons && !features.template))) ||
          !dots.some(d => d.id === defaultDot)} onClick={() => {
        save({ action: "configure", botId, credential: credential || undefined, features, allow: dots.map(d => d.id), defaultDot, disclose: true,
          ...(expectedVersion ? { expectedVersion } : {}) });
        key(""); agree(false);
      }}>保存并连接</Button></div>
    </div>
  </Section></>;
}
function Verification({ v, save, busy }: { v: NonNullable<BotView["verification"]>; save: (change: BotChange) => void; busy: boolean }) {
  const [passphrase, set] = useState("");
  return <Section title="独立验证" desc="只核验下方具体操作，成功后立即提交。请先与本人私聊中的编号核对。">
    <div className="set-stack">
      <strong>{v.challenge}</strong><p>{v.summary}</p>
      <TextField label="主控密钥库口令" type="password" value={passphrase} onChange={set} autoComplete="off"
        hint={"有效至 " + new Date(v.expires).toLocaleTimeString() + "。请勿在聊天中输入口令。"} />
      <div><Button disabled={!passphrase || busy} variant="primary" onClick={() => {
        save({ action: "verify", challenge: v.challenge, passphrase }); set("");
      }}>核验并执行本次操作</Button></div>
    </div>
  </Section>;
}
function Panel({ platform }: { platform: BotPlatform }) {
  const { api } = useServices();
  const [view, set] = useState<BotView>();
  const [error, report] = useState("");
  const [busy, lock] = useState(false);
  const [version, updated] = useState(0);
  const [verificationVersion, clearVerification] = useState(0);
  const [invitation, invite] = useState("");
  const path = "/private-bots/" + platform;
  useEffect(() => {
    let active = true;
    api.get<BotView>(path).then(v => { if (active) set(v); }, () => { if (active) report("无法读取配置，请检查配对和解锁状态。"); });
    return () => { active = false; };
  }, [api, path]);
  useEffect(() => {
    if (!invitation) return;
    const timer = setTimeout(() => invite(""), 180_000);
    return () => clearTimeout(timer);
  }, [invitation]);
  async function save(change?: BotChange) {
    report(""); lock(true);
    try {
      const v = change ? await api.post<BotView>(path, change) : await api.get<BotView>(path);
      if (change || v.candidate) invite(v.invitation ?? "");
      if (change?.action === "forget" || change?.action === "configure" || !change) updated(i => i + 1);
      set(v);
    } catch (e) {
      report(e instanceof Error ? e.message : "无法完成操作，请刷新状态。");
    } finally { lock(false); }
  }
  const candidate = view?.candidate;
  return <>
    <Section title={view?.status ?? "连接状态"} actions={<Button viewOnly disabled={busy} onClick={() => save()}>刷新状态</Button>}>
      {error && <p role="alert">{error}</p>}
      {view && <>
        <p>本人私聊 · {view.account ?? "未绑定"}　{view.delivery && "最近回复 · " + receipt[view.deliveryEvidence?.platform === "accepted" ? "sent" : view.deliveryEvidence?.platform ?? view.delivery]}</p>
        <p className="muted">仅回复发起私聊。审批请发 /inbox，进度请发 /status。{platform === "qq" ? "仅在五分钟回复窗口内尝试回复，不主动推送。" : "绑定后为本人注册命令菜单。"}功能取决于平台权限，实机能力待验。自检重连会废止现有按钮。</p>
        <p className="muted">发送 /settings 查看当前和默认 Dot。暂停整个 Dot 会影响所有入口，不会停止已运行的执行器。恢复手动暂停的 Dot 需在此验证。专业 Dot 也可在获准的可信私网浏览器用通行密钥验证。发送 <code>/step 任务编号</code> 查看步骤，在原话题发送 /verification 核对或撤回待验证操作。</p>
        <div className="actions">
          {view.enabled && <Button disabled={busy} onClick={() => save({ action: "check" })}>自检并重连</Button>}
          {view.enabled && (view.account ? <Button disabled={busy} onClick={() => save({ action: "unbind" })}>解除绑定</Button> :
            <Button disabled={busy || !view.connected} onClick={() => save({ action: "invite" })}>生成绑定邀请</Button>)}
          {view.enabled && <Button disabled={busy} onClick={() => save({ action: "disable" })}>停用并解绑</Button>}
          {view.configured && !view.enabled && <Button disabled={busy} onClick={() => save({ action: "forget" })}>移除主控凭据</Button>}
        </div>
      </>}
      {invitation && <p>三分钟内在机器人的本人私聊发送 <code>{invitation}</code>，收到核对信息后刷新状态。</p>}
      {candidate && <div><p>请核对私聊收到的账号和标识。若有不符，请重新生成邀请。</p>
        <p><strong>{candidate.account} · {candidate.challenge}</strong></p>
        <Button disabled={busy} onClick={() => save({ action: "confirm", account: candidate.account, challenge: candidate.challenge })}>一致，绑定本人</Button></div>}
    </Section>
    {view?.verification && <Verification key={view.verification.challenge + ":" + verificationVersion} v={view.verification} busy={busy} save={save} />}
    {view && <Configuration key={(view.configVersion ?? "") + ":" + version} view={view} busy={busy} save={save}
      clearVerification={() => clearVerification(n => n + 1)} />}
    <details><summary>命令与平台配置</summary>
      <p>可复制下列清单。QQ 开放平台若支持快捷菜单，将 feature_id 配置为不带斜杠的命令名。缺少按钮时按卡片提示发送 /do 引用，长卡片翻到末页再确认。引用仅限原话题，三分钟内有效。</p>
      <TextArea label="命令清单" value={menu} onChange={() => {}} rows={13} />
    </details>
  </>;
}
export function BotSettings({ selected, onSelect }: { selected?: BotPlatform; onSelect?: (p: BotPlatform) => void } = {}) {
  const [local, set] = useState<BotPlatform>("telegram");
  const platform = selected ?? local;
  return <>
    <Section title="私用机器人">
      <SelectField<BotPlatform> label="官方平台" value={platform} onChange={onSelect ?? set}
        options={[{ label: "Telegram", value: "telegram" }, { label: "QQ", value: "qq" }]} />
    </Section>
    <Panel key={platform} platform={platform} />
  </>;
}
