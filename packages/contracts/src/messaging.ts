// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

export const BotPlatform = z.enum(["telegram", "qq"]);
export type BotPlatform = z.infer<typeof BotPlatform>;
export const BotFeatures = z.strictObject({
  markdown: z.boolean(), stream: z.boolean(), buttons: z.boolean(),
  template: z.string().regex(/^[\w-]{0,80}$/),
});
export type BotFeatures = z.infer<typeof BotFeatures>;

const draftDots = z.array(z.string().min(1).max(256)).min(1).max(100)
  .refine(ids => new Set(ids).size === ids.length, "Dot 不能重复");
const draftBase = {
  botId: z.string().regex(/^[1-9]\d{2,19}$/),
  allow: draftDots.optional(), defaultDot: z.string().min(1).max(256).optional(),
};
/** Agent 只能提供非敏感草稿；凭据、同意、绑定和执行动作一律不能导入。 */
export const BotDraft = z.discriminatedUnion("platform", [
  z.strictObject({ platform: z.literal("qq"), ...draftBase, features: BotFeatures.partial().optional() }),
  z.strictObject({ platform: z.literal("telegram"), ...draftBase,
    features: z.strictObject({ buttons: z.boolean().optional(), stream: z.boolean().optional() }).optional() }),
]).superRefine((draft, ctx) => {
  if (draft.allow && draft.defaultDot && !draft.allow.includes(draft.defaultDot))
    ctx.addIssue({ code: "custom", message: "默认 Dot 必须在授权列表中", path: ["defaultDot"] });
  if (draft.platform !== "qq") return;
  const f = draft.features;
  if (f?.stream && f.markdown === false)
    ctx.addIssue({ code: "custom", message: "QQ 流式回复需要原生 Markdown", path: ["features", "stream"] });
  if (f?.buttons && f.markdown === false && f.template === "")
    ctx.addIssue({ code: "custom", message: "QQ 按钮需要 Markdown 或模板", path: ["features", "buttons"] });
});
export type BotDraft = z.infer<typeof BotDraft>;

export const BotChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("configure"), botId: z.string().regex(/^[1-9]\d{2,19}$/),
    credential: z.string().min(8).max(256).optional(), allow: z.array(z.string().min(1)).min(1).max(100),
    defaultDot: z.string().min(1), features: BotFeatures, disclose: z.literal(true),
    expectedVersion: z.uuid().optional() }),
  z.strictObject({ action: z.literal("verify"), challenge: z.string().min(1), passphrase: z.string().min(1).max(1024) }),
  z.strictObject({ action: z.literal("confirm"), account: z.string().min(1), challenge: z.string().min(1) }),
  z.strictObject({ action: z.enum(["invite", "unbind", "disable", "check", "forget"]) }),
]);
export type BotChange = z.infer<typeof BotChange>;
export interface BotView {
  platform: BotPlatform;
  /** 当前进程中的不透明配置版本；重启或任何持久化变更都会失效。旧主控可缺省。 */
  configVersion?: string;
  enabled: boolean;
  botId: string;
  configured: boolean;
  allow: string[];
  defaultDot: string;
  features: BotFeatures;
  connected: boolean;
  status: string;
  account: string | null;
  candidate: { account: string; challenge: string; expires: number } | null;
  invitation?: string;
  verification?: { challenge: string; summary: string; expires: number };
  dots: { id: string; name: string }[];
  deliveryEvidence?: { platform: "accepted" | "rejected" | "unknown" | "expired"; visibility: "unknown" };
  delivery?: "sent" | "rejected" | "unknown" | "expired";
}
export const BOT_MENU = {
  help: "查看私聊帮助", dots: "查看获准的 Dot", use: "切换当前 Dot", default: "设为新会话默认",
  settings: "默认 Dot、问答偏好、暂停或申请恢复",
  chat: "独立问答，+ 新建临时问答，> 追问，help 查看交接",
  verification: "查看或撤回本话题的待验证操作",
  new: "新建目标", activity: "最近任务、待办与状态", tasks: "列出任务", status: "查看进度", evidence: "查看验收证据",
  ask: "向该任务的 Dot 提问", reply: "查看私聊回复", review: "核对验收项",
  goal: "汇总同一目标的交付情况",
  accept: "确认本版负责人接单，不启动执行器",
  plan: "让总 Dot 拆解目标，确认后调用模型",
  structure: "分步修改步骤、依赖和验收规则", revise: "暂停并修订任务", dispatch: "选择步骤和执行器", step: "核对本轮执行步骤",
  pause: "暂停任务", resume: "恢复任务", cancel: "取消任务", inbox: "查看待办", open: "在主控定位",
} as const;
export type BotEvent = {
  account: string; thread: string; eventId: string; at: number; replyTo?: string;
  /** QQ 交互的事件包编号仅用于被动回复，应答和去重使用交互本身的 eventId。 */
  replyEventId?: string;
} & ({ kind: "message"; text: string } | { kind: "callback"; ref: string } | { kind: "menu"; command: keyof typeof BOT_MENU });

/** 身份来自主控持有的连接，事件本身不能申明来源、角色或可信度。 */
export interface BotCard {
  title: string;
  lines: string[];
  buttons: { ref: string; label: string }[];
}
export interface BotCapabilities {
  format: "text" | "entities" | "markdown" | "template";
  stream: "draft" | "replace" | null;
  edit: boolean;
  menu: "commands" | "manual" | null;
  buttons: boolean;
  activePush: boolean;
  maxLength: number;
  replyMs: number | null;
  minFrameMs: number;
}
