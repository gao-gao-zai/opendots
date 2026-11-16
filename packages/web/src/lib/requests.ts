// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里一条请求怎么回复（m1-spec 2.3）：哪些按钮、要不要输入框。纯函数，便于测试。
import type { Request } from "@opendots/contracts";

export type OptionTone = "approve" | "reject" | "neutral";

export interface ResponseOption {
  id: string;
  label: string;
  tone: OptionTone;
}

export interface ResponseUi {
  /** 还能不能回复：只有 pending、且不是 not_resumable。 */
  canRespond: boolean;
  options: ResponseOption[];
  /** 有没有文字输入框。 */
  allowText: boolean;
  /** 只能用文字回答（没有选项的提问）。 */
  textOnly: boolean;
  textLabel: string;
}

const PLATFORM_DEFAULT = [
  { id: "approve", label: "批准" },
  { id: "reject", label: "拒绝" },
];

export function optionTone(id: string): OptionTone {
  const s = id.toLowerCase();
  if (/reject|declin|deny|cancel|abort|refuse/.test(s)) return "reject";
  if (/approv|accept|allow|^yes$|grant/.test(s)) return "approve";
  return "neutral";
}

function withTone(options: readonly { id: string; label: string }[]): ResponseOption[] {
  return options.map((o) => ({ id: o.id, label: o.label, tone: optionTone(o.id) }));
}

export function responseUi(r: Request): ResponseUi {
  const canRespond = r.status === "pending" && r.responseCapability !== "not_resumable";
  switch (r.kind) {
    case "agent_question":
    case "dot_question":
      return {
        canRespond,
        options: withTone(r.options),
        allowText: true,
        textOnly: r.options.length === 0,
        textLabel: "你的回答",
      };
    case "agent_approval":
      return {
        canRespond,
        options: withTone(r.options.length ? r.options : PLATFORM_DEFAULT),
        allowText: false,
        textOnly: false,
        textLabel: "",
      };
    case "workspace_request":
    case "spawn_approval":
    case "command_config_approval":
    // 里程碑 2 的平台请求（m2-spec 3.2、4.2），F 块细化。
    case "dot_proposal":
    case "info_approval":
      return {
        canRespond,
        options: withTone(r.options.length ? r.options : PLATFORM_DEFAULT),
        allowText: true,
        textOnly: false,
        textLabel: "附一句说明（可选，会告诉 Dot）",
      };
  }
}

/** 请求附带的数据（派活批准、工作区申请、命令批准的参数），按对象读。 */
export function requestData(r: Request): Record<string, unknown> {
  const d = r.data;
  return typeof d === "object" && d !== null && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
}

export function dataString(d: Record<string, unknown>, key: string): string | null {
  const v = d[key];
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return null;
}
