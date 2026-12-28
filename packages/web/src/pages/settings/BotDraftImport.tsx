// SPDX-License-Identifier: GPL-3.0-or-later
import { BotDraft, type BotFeatures, type BotView } from "@opendots/contracts";
import { ReceiveAgentDraft } from "./AgentDrafts.tsx";
import { useState } from "react";
import { Button } from "../../components/Button.tsx";
import { TextArea } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";

export type BotDraftTarget = Pick<BotView, "botId" | "allow" | "defaultDot" | "features">;
export type BotDraftPreview = { before: BotDraftTarget; after: BotDraftTarget; expectedVersion: string };

/** Local parsing only: never upload the pasted JSON or include it in error reports. */
export function parseBotDraft(raw: string): BotDraft {
  if (raw.length > 16_000) throw Error("方案过长，请只保留机器人配置字段。");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw Error("请输入完整 JSON 对象，不要包含代码围栏或说明文字。"); }
  const result = BotDraft.safeParse(parsed);
  if (!result.success) throw Error("方案字段或组合无效。仅接受平台、机器人编号、Dot 列表、默认 Dot 和平台功能；不能包含凭据、同意或执行动作。");
  return result.data;
}

export function previewBotDraft(raw: string, view: BotView): BotDraftPreview {
  return mergeBotDraft(parseBotDraft(raw), view);
}

function mergeBotDraft(draft: BotDraft, view: BotView): BotDraftPreview {
  if (!view.configVersion) throw Error("请更新主控后再导入方案，或使用原有手动表单。");
  if (draft.platform !== view.platform) throw Error("方案平台与当前页不一致，请先选择对应平台。");
  const allow = draft.allow ?? view.allow;
  const defaultDot = draft.defaultDot ?? view.defaultDot;
  if (allow.some(id => !view.dots.some(d => d.id === id))) throw Error("方案引用了不存在或已归档的 Dot，请选择现有 Dot。");
  if (defaultDot && !allow.includes(defaultDot)) throw Error("默认 Dot 必须在授权列表中，请同时列明授权列表和默认 Dot。");
  const features: BotFeatures = { ...view.features, ...draft.features };
  if (view.platform === "qq" && (features.stream && !features.markdown ||
      features.buttons && !features.markdown && !features.template))
    throw Error("QQ 流式回复需要原生 Markdown，按钮需要 Markdown 或已审核模板。请修改方案。");
  const copy = (v: BotDraftTarget): BotDraftTarget => ({ botId: v.botId, allow: [...v.allow],
    defaultDot: v.defaultDot, features: { ...v.features } });
  return { before: copy(view), after: copy({ botId: draft.botId, allow, defaultDot, features }), expectedVersion: view.configVersion };
}

export function BotDraftDifference({ preview, view }: { preview: BotDraftPreview; view: BotView }) {
  const name = (id: string) => view.dots.find(d => d.id === id)?.name + " · " + id;
  const dots = (ids: string[]) => ids.length ? ids.map(name).join("；") : "尚未选择，需在表单补齐";
  const feature = (f: BotFeatures) => [view.platform === "qq" && "Markdown " + (f.markdown ? "开" : "关"),
    "按钮 " + (f.buttons ? "开" : "关"), "流式 " + (f.stream ? "开" : "关"),
    view.platform === "qq" && "模板 " + (f.template || "无")].filter(Boolean).join("，");
  const { before, after } = preview;
  return <div>
    <p>机器人编号：{before.botId || "未配置"} → {after.botId}</p>
    <p>授权 Dot：{dots(before.allow)} → {dots(after.allow)}</p>
    <p>新会话默认 Dot：{before.defaultDot ? name(before.defaultDot) : "尚未选择"} → {after.defaultDot ? name(after.defaultDot) : "需在表单补齐"}</p>
    <p>平台功能：{feature(before.features)} → {feature(after.features)}</p>
    <p>确认后仅填入表单。保存并连接会重连、废止旧按钮、待验证操作及未发送内容。同一机器人留空凭据会沿用本人绑定；填写新凭据会停用旧连接并清除绑定，需重新邀请和核对本人。更换编号必须在主控填写对应凭据。</p>
    <p>本人仍需在下方填写凭据、重新勾选披露同意，并核对平台实际权限。方案不能代替开通权限；连接成功也不代表消息已送达。</p>
  </div>;
}

export function BotDraftImport({ view, busy, clearSensitive, apply, initialDraft }: {
  view: BotView; busy: boolean; clearSensitive: () => void;
  apply: (preview: BotDraftPreview) => void;
  /** 仅预填文本；接收新外部方案时以请求编号作为组件 key 重新挂载，仍须本人点击预览。 */
  initialDraft?: string;
}) {
  const [raw, setRaw] = useState(initialDraft ?? "");
  const [preview, setPreview] = useState<BotDraftPreview>();
  const [error, setError] = useState("");
  return <Section title="导入 Agent 机器人方案" desc="仅在本地解析 JSON。不要粘贴 AppSecret、Bot Token、口令、绑定邀请或核验信息。">
    <ReceiveAgentDraft destination={view.platform} onReceive={text => {
      setRaw(text); setPreview(undefined); setError(""); clearSensitive();
    }} />
    <TextArea label="Agent JSON 方案" value={raw} rows={5} onChange={text => { setRaw(text); setPreview(undefined); setError(""); }} />
    <Button disabled={busy || !raw.trim()} onClick={() => {
      clearSensitive(); setPreview(undefined); setError(""); setRaw("");
      try {
        const draft = parseBotDraft(raw);
        setRaw(JSON.stringify(draft, null, 2));
        setPreview(mergeBotDraft(draft, view));
      }
      catch (e) { setError(e instanceof Error ? e.message : "无法预览方案。"); }
    }}>预览方案并清空凭据与同意</Button>
    {error && <p role="alert">{error}</p>}
    {preview && <>
      <BotDraftDifference preview={preview} view={view} />
      {preview.expectedVersion !== view.configVersion && <p role="alert">配置已变化，请刷新并重新预览。</p>}
      <Button disabled={busy || preview.expectedVersion !== view.configVersion} onClick={() => {
        clearSensitive(); apply(preview); setPreview(undefined); setRaw("");
      }}>确认差异，将方案填入表单</Button>
    </>}
  </Section>;
}
