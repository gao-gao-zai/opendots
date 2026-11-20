// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 暂停横幅的文字（m5-spec 11.2"按状态写清下一步"，审查 DOT-5）：按暂停原因写下一步。
// - 花费上限（6.5、6.6）：花了多少 / 上限多少；放行这个周期，或者把上限调高后再恢复；直接恢复的话下一次请求前查到还在上限会再暂停；
//   下一个周期会不会自动恢复照设置写（budget.autoResume）；压缩停在半路的，放行后接着压缩（2.12）；
// - 额度用完（2.14）：<大脑> 的额度用完了，到点自动恢复（pausedUntil），不用点恢复；
// - 自带工具被调用（2.9）：说明自带工具没关干净；检查对话，去"外部智能体"里重新核对这个条目，再恢复；
// - 失控保护、你暂停的：检查对话后恢复；
// - 全局暂停（m6-spec 4.7，原因 platform）：所有工作一起恢复要点页面顶上（或托盘菜单）的"继续"；这里的"恢复"只恢复这一个 Dot，
//   不是主按钮。它要派的 Agent 照样排队（core/schedule.ts 的 platformBlocker 只放行你直接对 Agent 做的事）。
// 纯函数，便于测试；数字照服务端算好的（GET /dots/:id/costs 的 caps），网页不自己加总（不变量 17）。
import type { DotBrain, DotPauseReason } from "@opendots/contracts";
import type { CapLine } from "../../api/costs.ts";
import { brainText, dotPauseReason, label } from "../../i18n/zh.ts";
import { capLineValue, isCostPause, overCapForPause } from "./spend.ts";
import { friendlyTime } from "./time.ts";

export interface PauseBannerInput {
  reason: DotPauseReason | null;
  /** 因花费上限暂停时的周期（Dot.pausedPeriod）。 */
  pausedPeriod: string | null;
  /** 额度用完时到点自动恢复的时间（Dot.pausedUntil）。 */
  pausedUntil: string | null;
  brainKind: DotBrain["kind"];
  /** 服务端算好的上限现状（还没读到为 null）。 */
  caps: readonly CapLine[] | null;
  /** 下一个周期自动恢复（settings.budget.autoResume；还没读到为 null）。 */
  autoResume: boolean | null;
  /** 有一次压缩停在半路。 */
  compacting: boolean;
  /** 最近一条"自带工具被调用了"的通知正文（写了是哪种工具）。 */
  builtinNotice: string | null;
  now?: Date;
}

export interface PauseBanner {
  text: string;
  /** "恢复"是不是主按钮：花费上限（放行是主按钮）、到点自动恢复的额度用完时不是。 */
  resumePrimary: boolean;
  /** 额外的一个去处：调高上限、去外部智能体核对。 */
  link: "dotCap" | "totalCap" | "runtime" | null;
}

/** 因哪一种上限暂停：Dot 自己的还是平台总的，日还是月。 */
function capOf(reason: DotPauseReason, pausedPeriod: string | null, caps: readonly CapLine[] | null): CapLine | null {
  const kind = overCapForPause(reason, pausedPeriod);
  const scope = reason === "total_cost" ? "total" : "dot";
  return caps?.find((l) => l.scope === scope && l.periodKind === kind) ?? null;
}

export function pauseBanner(i: PauseBannerInput): PauseBanner {
  const why = i.reason ? label(dotPauseReason, i.reason) : null;
  const head = `已暂停${why ? `：${why}` : ""}`;
  const brain = i.brainKind === "api" ? "大脑" : brainText.kindShort[i.brainKind];
  if (i.reason && isCostPause(i.reason)) {
    const daily = overCapForPause(i.reason, i.pausedPeriod) === "daily";
    const cap = capOf(i.reason, i.pausedPeriod, i.caps);
    const parts = [`${head}${cap ? `（${capLineValue(cap)}）` : ""}。`];
    parts.push(
      `点“${daily ? "今天放行" : "本月放行"}”，或者把上限调高后再恢复；直接恢复的话，下一次请求前查到还在上限会再暂停。`,
    );
    if (i.autoResume === true) parts.push(daily ? "不处理的话，明天 0 点自动恢复。" : "不处理的话，下个月 1 号自动恢复。");
    else if (i.autoResume === false) parts.push("设置里关了自动恢复：到了新的周期也要你来恢复。");
    if (i.compacting) parts.push("压缩停在半路，放行或恢复后接着压缩。");
    return { text: parts.join(""), resumePrimary: false, link: i.reason === "total_cost" ? "totalCap" : "dotCap" };
  }
  if (i.reason === "account_limit") {
    const text = i.pausedUntil
      ? `已暂停：${brain} 的额度用完了。预计 ${friendlyTime(i.pausedUntil, i.now)} 自动恢复，不用点恢复；没送出的消息都留着。`
      : `已暂停：${brain} 的额度用完了。额度恢复后点“恢复”；没送出的消息都留着。`;
    return { text, resumePrimary: !i.pausedUntil, link: null };
  }
  if (i.reason === "builtin_tool") {
    const what = i.builtinNotice ?? `${brain} 自带的工具被调用了，说明自带工具没有关干净，平台已经打断这一轮。命令可能在打断之前已经跑完了。`;
    return { text: `已暂停：${what} 先检查对话，再去“外部智能体”里重新核对这个条目，然后恢复。`, resumePrimary: true, link: "runtime" };
  }
  if (i.reason === "platform") {
    return {
      text: "已暂停：你暂停了所有工作。点页面顶上的“继续”，或者托盘菜单里的“继续”，所有工作一起恢复；在这里点“恢复”只恢复这一个 Dot，它要派的 Agent 还是要等所有工作继续以后才启动。",
      resumePrimary: false,
      link: null,
    };
  }
  if (i.reason === "runaway_tool_calls" || i.reason === "runaway_model_requests") {
    return { text: `${head}。检查对话，确认它没有在打转，再点“恢复”。`, resumePrimary: true, link: null };
  }
  return { text: head, resumePrimary: true, link: null };
}
