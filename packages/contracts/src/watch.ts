// SPDX-License-Identifier: GPL-3.0-or-later
import type { PlatformQuota, QuotaWindow } from "./quotas.ts";
import { materialInstruction } from "./conversation-language.ts";

export type WatchRule =
  | { kind: "quota"; sourceId: string; window: string; unit: QuotaWindow["unit"]; threshold: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "once"; at: number }
  | { kind: "event"; projectId: string | null; filter: "issues" | "changes" };

export interface WatchDraft {
  title: string;
  timeZone: string;
  expiresAt: number;
  rule: WatchRule;
}

export interface WatchItem extends WatchDraft {
  id: string;
  dotId: string;
  revision: number;
  status: "active" | "paused" | "revoked" | "expired";
  source: string;
  lastCheckAt: number | null;
  nextCheckAt: number | null;
  gap: { from: number; to: number; reason: string } | null;
  explanation: string;
  notice: { id: string; text: string; at: number; read: boolean } | null;
}
export interface WatchPage {
  enabled: boolean;
  items: WatchItem[];
}
export interface WatchPreview {
  draft: WatchDraft;
  proof: string | null;
  missing: string[];
  sources: PlatformQuota[];
  projects: { id: string; name: string }[];
  source: string;
  nextCheckAt: number | null;
  explanation: string;
}
export function watchAction(text: string): "create" | "edit" | "pause" | "resume" | "delete" | "list" {
  const raw = text.trim().replace(/^(?:麻烦|请|帮我|给我|先|把|将|\s)+/u, "");
  if (/^(?:删除|取消|移除|停止|关闭|退订|不用再|别再|不要再)|(?:关注|订阅|提醒).{0,40}(?:删掉|删除|取消|关闭)$/u.test(raw)) return "delete";
  if (/^(?:暂停|停用)|(?:关注|订阅|提醒).{0,40}(?:暂停|停用)$/u.test(raw)) return "pause";
  if (/^(?:恢复|重新开启|重启|继续)|(?:关注|订阅|提醒).{0,40}(?:恢复|继续)$/u.test(raw)) return "resume";
  if (/^(?:修改|调整|更改|改成|改为)|(?:提醒|关注|订阅).{0,40}(?:改成|改为|调整到|换成)/u.test(raw)) return "edit";
  if (/^(?:查看|看看|列出|显示|管理|我的|有哪些)|^(?:提醒|关注|订阅)(?:列表|项)?[？?。]*$/u.test(raw)) return "list";
  return "create";
}

/** Opens a local review only. This hint can never authorize a change. */
export function ongoingIntent(input: string): "experience" | "watch" | null {
  const text = input.trim();
  if (!text || text.length > 1500 || text.startsWith("/") || materialInstruction(text)) return null;
  const direct = text.replace(/^(?:(?:麻烦|请|帮我|给我|先)\s*)+/u, "");
  if (/^(?:如何|怎么|为什么|解释|请教|讲讲|介绍|翻译|讨论|写一|如果|不必|不要(?!再)|不想|不用(?!再)|别(?!再)|没有让|不做|不设置)|[?？]$|(?:有什么(?!变化[，,\s]*(?:请)?(?:提醒我|通知我|告诉我))|意味着什么|是否会|需不需要|应该怎么|要怎么|怎么做|为什么要)|(?:是什么意思|是什么|怎么设置|怎么配置|如何配置|能否设置|是否支持|吗|呢)[。！!]*$/u.test(direct)) return null;
  // Leave material and mixed stop requests to the existing conversation router.
  if (/[「“"‘].*(?:提醒|关注|订阅|以后|记住)|(?:暂停|停止|取消|停下|中止|终止)(?:一下|正在进行的|所有|全部|这个|当前|其他|所有的|整个|这项|那个|我的|所有正在执行的|\s)*(?:任务|检查|目标|工作|执行|写入|运行|部署|发布)(?!提醒|关注|订阅)/u.test(text)) return null;
  if (/^(?:那就)?(?:记住|记下|保存为(?:个人偏好|项目经验|经验))/u.test(direct)) return "experience";
  const manage = /^(?:修改|删除|取消|暂停|恢复|重新开启|继续|停用|关闭|移除|停止|退订|别再|不要再|不用再|查看|管理|看看|列出|显示|调整|更改|把|将|我的|有哪些).{0,40}(?:提醒|订阅|关注)/u;
  const reminder = /^(?:关注|订阅|盯着|盯住|提醒我|通知我|提醒列表|定时汇总)|(?:额度|配额|剩余|余额|低于|每天|每日|每晚|每早|到期|有(?:什么)?变化|有新问题|进度|失败|异常|今天|明天|今晚|明早|明晚|后天|分钟后|小时后|天后|点|时|[:：]\d{2}).{0,60}(?:提醒我|通知我|告诉我|汇总|提醒)/u;
  if (manage.test(direct) || reminder.test(direct)) return "watch";
  const future = direct.replace(/^(?:以后|今后|从今以后|下次也|一直都)\s*/u, "");
  if (future !== direct && /^(?:(?:这个项目|本项目|这个任务|这类工作|所有项目|对我|回答时|你|我们|都|也|一律)[，,\s]*)*(?:只|仅|别|不|禁止|先|必须|请|要|记得|使用|统一|默认|优先|总是|这样做|这么做|用|按|保持|遵守|每次|都|继续)/u.test(future) &&
      !/(?:怎样|怎么|如何|为什么|会不会|是否|给点建议)/u.test(future)) return "experience";
  return null;
}
