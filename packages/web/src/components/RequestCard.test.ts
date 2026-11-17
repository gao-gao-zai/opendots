// SPDX-License-Identifier: GPL-3.0-or-later
// 请求卡上的按钮文字（批准 / 拒绝）、哪几个决定放按钮，以及抽屉状态行里的一句话。
import { describe, expect, it } from "vitest";
import { decisionLabel, requestSummary, splitDecisions } from "./RequestCard.tsx";
import type { ResponseOption } from "../lib/requests.ts";
import { request } from "../test/fixtures.ts";

const opt = (id: string, label: string, tone: ResponseOption["tone"]): ResponseOption => ({ id, label, tone });

describe("decisionLabel", () => {
  it("允许、授予之类统一写成批准，不批准、不允许写成拒绝", () => {
    expect(decisionLabel(opt("accept", "允许", "approve"))).toBe("批准");
    expect(decisionLabel(opt("grant", "授予（仅这一轮）", "approve"))).toBe("批准（仅这一轮）");
    expect(decisionLabel(opt("reject", "不批准", "reject"))).toBe("拒绝");
    expect(decisionLabel(opt("decline", "不允许", "reject"))).toBe("拒绝");
  });
  it("带范围的照原样", () => {
    expect(decisionLabel(opt("acceptForSession", "本会话内都批准", "approve"))).toBe("本会话内都批准");
    expect(decisionLabel(opt("cancel", "拒绝并中止这一轮", "reject"))).toBe("拒绝并中止这一轮");
    expect(decisionLabel(opt("other", "以后再说", "neutral"))).toBe("以后再说");
  });
});

describe("splitDecisions", () => {
  it("第一个批准类和第一个拒绝类放按钮，其余进菜单", () => {
    const options = [
      opt("accept", "批准", "approve"),
      opt("acceptForSession", "本会话内都批准", "approve"),
      opt("decline", "拒绝", "reject"),
      opt("cancel", "拒绝并中止这一轮", "reject"),
    ];
    const { buttons, more } = splitDecisions(options);
    expect(buttons.map((o) => o.id)).toEqual(["accept", "decline"]);
    expect(more.map((o) => o.id)).toEqual(["acceptForSession", "cancel"]);
  });
  it("认不出的选项全放按钮", () => {
    const options = [opt("a", "甲", "neutral"), opt("b", "乙", "neutral")];
    expect(splitDecisions(options)).toEqual({ buttons: options, more: [] });
  });
});

describe("requestSummary", () => {
  it("运行命令的审批写成等你批准一条命令", () => {
    expect(requestSummary(request({ title: "运行命令", body: "命令：pnpm db:migrate\n原因：加一列" }))).toBe("等你批准一条命令");
  });
  it("提问、派活", () => {
    expect(requestSummary(request({ kind: "agent_question", title: "问一下" }))).toBe("在问你一个问题");
    expect(requestSummary(request({ kind: "spawn_approval", title: "派活" }))).toBe("等你批准派出");
  });
});
