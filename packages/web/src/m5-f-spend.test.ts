// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，Agent 和任务单上的花费（m5-spec 5.7、6.2、6.7～6.9、11.2）：每一轮的花费和来源、进程中断的轮标
// "最后几秒的用量可能没记上"、"由外部程序「名字」新建"、任务单的预算（设、改、清掉）和这张单下每一轮的花费。
// 服务端渲染跑一遍（node 环境），数据事先放进查询缓存。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { qk } from "./api/keys.ts";
import { planCacheOps } from "./api/cacheUpdates.ts";
import { claudeCostView, queuedNextLink, statusNote } from "./pages/agents/AgentBits.tsx";
import { AgentDetail } from "./pages/agents/AgentDetail.tsx";
import { AgentPanel } from "./pages/agents/AgentPanel.tsx";
import { AgentTimeline } from "./pages/agents/Timeline.tsx";
import { SPEND_INCOMPLETE_TEXT, spendIncomplete, spendText, spendTitle } from "./pages/dots/spend.ts";
import { woBudgetEditable, woBudgetIssue, woBudgetPercent, woBudgetState, woBudgetValue, woSpendLines, woSpentText } from "./pages/work-orders/budget.ts";
import { WorkOrderBudgetPanel, WorkOrderSpendSection } from "./pages/work-orders/WorkOrderBudget.tsx";
import { WORK_ORDER_DONE } from "./lib/status.ts";
import { agent, agentSpend, agentTurn, runtime, tokenView } from "./test/fixtures.ts";
import { infoTask, workOrder } from "./test/m2-f-fixtures.ts";
import { emptyPage, ssr } from "./test/ssr.ts";
import type { StoredEvent, WorkOrderDetail } from "@opendots/contracts";

const items = { pages: [emptyPage], pageParams: [null] };

it("账号额度变化时刷新 Dot 花费卡", () => {
  const event = { body: { type: "account.updated", payload: { id: "acc:codex:default" } } } as StoredEvent;
  expect(planCacheOps(event)).toEqual([{ op: "invalidate", key: qk.dotCosts() }, { op: "invalidate", key: qk.quotas() }]);
});

function detail(over: Partial<WorkOrderDetail> = {}): WorkOrderDetail {
  return { ...workOrder(), agents: [agent()], infoTasks: [], dotMails: [], ...over };
}

describe("一轮 Agent 的花费（m5-spec 6.2、6.8、6.9）", () => {
  it("金额带来源；同一轮里有模型没单价的补一句；整轮没单价的写出模型", () => {
    expect(spendText(agentSpend())).toBe("$0.42（代理估算）");
    expect(spendText(agentSpend({ unpricedModels: ["kimi-k3"] }))).toBe("$0.42（代理估算），另有 kimi-k3 单价未知、没算进去");
    expect(spendText(agentSpend({ costUsd: null, unpricedModels: ["kimi-k3"] }))).toBe("单价未知（kimi-k3）");
    // 不计量的直接写这一轮的 token（审查 SPEND-1）
    expect(spendText(agentSpend({ costUsd: null, source: "unmetered" }))).toBe("走订阅额度，不计入花费 · 54k token");
  });

  it("悬停写来源的说法、请求和 token、模型、单价", () => {
    const t = spendTitle(agentSpend());
    expect(t).toContain("平台按代理读到的用量估算");
    expect(t).toContain("4 次请求：输入 52k，缓存读 30k，缓存写 1.0k，输出 2.1k");
    expect(t).toContain("模型：claude-sonnet-4-5");
    expect(t).toContain("单价：catalog:anthropic/claude-sonnet-4-5");
  });

  it("结束了但最后一次记的不是结束时那一次：最后几秒的用量可能没记上；在跑的不算", () => {
    expect(spendIncomplete({ status: "interrupted", spend: agentSpend({ complete: false }) })).toBe(true);
    expect(spendIncomplete({ status: "running", spend: agentSpend({ complete: false }) })).toBe(false);
    expect(spendIncomplete({ status: "completed", spend: agentSpend() })).toBe(false);
    expect(spendIncomplete({ status: "failed", spend: null })).toBe(false);
  });

  it("时间线每一轮的标题上写花费；进程中断的轮标出来；在跑的写'到现在'", () => {
    const turns = [
      agentTurn({ id: "t1", ordinal: 0, status: "interrupted", spend: agentSpend({ complete: false }) }),
      agentTurn({ id: "t2", ordinal: 1, status: "running", completedAt: null, spend: agentSpend({ costUsd: 0.05 }) }),
    ];
    const out = ssr((qc) => {
      qc.setQueryData(qk.agentTurns("ag_1"), { items: turns, nextCursor: null });
      qc.setQueryData(qk.agentItems("ag_1"), items);
    })(createElement(AgentTimeline, { agentId: "ag_1" }));
    expect(out).toContain("花费 $0.42（代理估算）");
    expect(out).toContain(SPEND_INCOMPLETE_TEXT);
    expect(out).toContain("到现在花费 $0.05（代理估算）");
    expect(out.match(/最后几秒的用量可能没记上/g)?.length).toBe(1);
  });
});

describe("Agent 抽屉：最近一轮的花费、由外部程序新建（m5-spec 5.7、11.2）", () => {
  it("写最近一轮的花费；外部程序建的写'由外部程序「名字」新建'", () => {
    const a = agent({ createdViaTokenId: "tok_1", turnCount: 2 });
    const out = ssr((qc) => {
      qc.setQueryData(qk.agent("ag_1"), a);
      qc.setQueryData(qk.agentItems("ag_1"), items);
      qc.setQueryData(qk.agentTurns("ag_1"), {
        items: [agentTurn({ id: "t1", ordinal: 0, spend: agentSpend({ costUsd: 0.1 }) }), agentTurn({ id: "t2", ordinal: 1, status: "failed", spend: agentSpend({ complete: false }) })],
        nextCursor: null,
      });
      qc.setQueryData(qk.apiTokens(), { items: [tokenView()], nextCursor: null });
    })(createElement(AgentPanel, { agentId: "ag_1" }));
    expect(out).toContain("<dt>最近一轮花费</dt>");
    expect(out).toContain("$0.42（代理估算）");
    expect(out).toContain(SPEND_INCOMPLETE_TEXT);
    expect(out).toContain("<dt>来历</dt>");
    expect(out).toContain("由外部程序「笔记本上的 Claude Code」新建");
  });

  it("不是外部程序建的没有'来历'一行；没记过花费的没有花费一行", () => {
    const out = ssr((qc) => {
      qc.setQueryData(qk.agent("ag_1"), agent({ turnCount: 1 }));
      qc.setQueryData(qk.agentItems("ag_1"), items);
      qc.setQueryData(qk.agentTurns("ag_1"), { items: [agentTurn()], nextCursor: null });
    })(createElement(AgentPanel, { agentId: "ag_1" }));
    expect(out).not.toContain("来历");
    expect(out).not.toContain("最近一轮花费");
  });
});

describe("任务单的预算（m5-spec 6.7）", () => {
  it("预算的值、到了 80% 和到了预算的说法；没设的不写状态", () => {
    expect(woBudgetValue(workOrder())).toBe("没设");
    expect(woBudgetValue(workOrder({ budget: { costUsd: 5, warned: false, reached: false } }))).toBe("$5.00");
    expect(woBudgetState(workOrder())).toBeNull();
    expect(woBudgetState(workOrder({ budget: { costUsd: 5, warned: true, reached: false } }))?.text).toBe("到了 80%");
    const reached = woBudgetState(workOrder({ budget: { costUsd: 5, warned: true, reached: true } }));
    expect(reached?.tone).toBe("danger");
    expect(reached?.detail).toContain("新一轮、新派出在排队，正在跑的这一轮不打断，任务单不作废");
  });

  it("填的金额：至少 $0.01；结束的任务单不能改", () => {
    expect(woBudgetIssue(null)).toContain("清掉预算");
    expect(woBudgetIssue(0.001)).toBe("至少 $0.01");
    expect(woBudgetIssue(Number.NaN)).toBe("金额要是数字");
    expect(woBudgetIssue(3)).toBeNull();
    expect(woBudgetEditable(workOrder({ status: "completed" }), WORK_ORDER_DONE)).toBe(false);
    expect(woBudgetEditable(workOrder(), WORK_ORDER_DONE)).toBe(true);
  });

  it("这张单下每一轮的花费：只要这一轮开始时属于这张单、记过花费的，新的在前，轮次和时间线一样", () => {
    const wo = detail({ agents: [agent({ id: "ag_1", title: "修登录" }), agent({ id: "ag_2", title: "写测试" })] });
    const turns: Record<string, ReturnType<typeof agentTurn>[]> = {
      ag_1: [
        agentTurn({ id: "a1", agentId: "ag_1", ordinal: 0, workOrderId: "wo_0", spend: agentSpend(), startedAt: "2026-11-19T00:00:00.000Z" }),
        agentTurn({ id: "a2", agentId: "ag_1", ordinal: 1, spend: agentSpend(), startedAt: "2026-11-19T02:00:00.000Z" }),
        agentTurn({ id: "a3", agentId: "ag_1", ordinal: 2, spend: null, startedAt: "2026-11-19T03:00:00.000Z" }),
      ],
      ag_2: [agentTurn({ id: "b1", agentId: "ag_2", ordinal: 0, spend: agentSpend(), startedAt: "2026-11-19T01:00:00.000Z" })],
    };
    const lines = woSpendLines(wo, (id) => turns[id]);
    expect(lines.map((l) => [l.key, l.agentTitle, l.round])).toEqual([
      ["a2", "修登录", 2],
      ["b1", "写测试", 1],
    ]);
  });

  it("任务单页：已花 / 预算（平台算好的合计）、进度条、分 Agent 和信息搜集、到了 80%、算哪些、每一轮的花费（审查 WO-1）", () => {
    const wo = detail({
      budget: { costUsd: 5, warned: true, reached: false },
      cost: { totalUsd: 4.1, agentsUsd: 3.9, infoUsd: 0.2 },
      infoTasks: [infoTask({ workOrderId: "wo_1", usage: { ...infoTask().usage, costUsd: 0.2 } })],
    });
    const out = ssr((qc) =>
      qc.setQueryData(qk.agentTurns("ag_1"), { items: [agentTurn({ spend: agentSpend({ costUsd: null, unpricedModels: ["kimi-k3"] }) })], nextCursor: null }),
    )(createElement(WorkOrderSpendSection, { wo }));
    expect(out).toContain("花费和预算");
    expect(out).toContain("$5.00");
    expect(out).toContain("到了 80%");
    expect(out).toContain("改预算");
    expect(out).toContain("只算这个任务单下有计量的 Agent、信息搜集和自动审核，不含 Dot 自己的对话");
    expect(out).toContain("已花 $4.10 / 预算 $5.00");
    expect(out).toMatch(/class="progress wo-budget-bar is-warn"[^>]*aria-valuenow="82"/);
    expect(out).toContain("Agent $3.90 · 信息搜集 $0.20");
    expect(out).not.toContain("网页上暂时看不到");
    expect(out).toContain("1 个有花费");
    expect(out).toContain("Agent 记过的花费（1 轮）");
    expect(out).toContain("单价未知（kimi-k3）");
  });

  it("已花的说法：没设预算、老的后台没给合计", () => {
    expect(woSpentText(workOrder({ budget: { costUsd: 2, warned: false, reached: false } }))).toBe("预算 $2.00");
    expect(woSpentText({ ...workOrder(), cost: { totalUsd: 1.62, agentsUsd: 1.62, infoUsd: 0 } })).toBe("已花 $1.62 · 没设预算");
    expect(woBudgetPercent({ ...workOrder(), cost: { totalUsd: 1.62, agentsUsd: 1.62, infoUsd: 0 } })).toBeNull();
    expect(woBudgetPercent({ ...workOrder({ budget: { costUsd: 1, warned: true, reached: true } }), cost: { totalUsd: 1.5, agentsUsd: 1.5, infoUsd: 0 } })).toBe(100);
  });

  it("抽屉：没设的写'没设'和'设预算'；结束的任务单不给改", () => {
    const out = ssr()(createElement(WorkOrderBudgetPanel, { wo: detail() }));
    expect(out).toContain("没设");
    expect(out).toContain("设预算");
    const done = ssr()(createElement(WorkOrderBudgetPanel, { wo: detail({ status: "completed", budget: { costUsd: 2, warned: true, reached: true } }) }));
    expect(done).not.toContain("改预算");
    expect(done).toContain("任务单已经结束，不能再改");
  });
});

describe("Agent 的花费那一行和排队的下一步（审查 AG-1、AG-2）", () => {
  const claudeAgent = agent({ driver: "claude", runtimeId: "rt:claude", costUsd: 0.4231, turnCount: 2 });
  const panel = (auth: "subscription" | "api_key", a = claudeAgent) =>
    ssr((qc) => {
      qc.setQueryData(qk.agent("ag_1"), a);
      qc.setQueryData(qk.agentItems("ag_1"), items);
      qc.setQueryData(qk.agentTurns("ag_1"), emptyPage);
      qc.setQueryData(qk.runtimes(), { items: [runtime({ id: "rt:claude", kind: "claude", name: "Claude", claude: { auth, configDir: null, executable: null } })], nextCursor: null });
    })(createElement(AgentPanel, { agentId: "ag_1" }));

  it("订阅登录的 Claude：写成按价目表折算、走订阅额度不计入花费，不写成花费", () => {
    expect(claudeCostView(claudeAgent, "subscription")).toEqual({
      label: "按价目表折算",
      value: "约 $0.42",
      note: "走订阅额度，不计入花费",
      title: expect.stringContaining("花费上限也管不到"),
    });
    expect(claudeCostView(claudeAgent, "api_key")).toMatchObject({ label: "花费", value: "$0.42", note: "Claude 估算" });
    expect(claudeCostView(claudeAgent, null)).toMatchObject({ label: "花费" });
    expect(claudeCostView({ driver: "codex", costUsd: 1 }, "subscription")).toBeNull();
    const sub = panel("subscription");
    expect(sub).toContain("约 $0.42");
    expect(sub).toContain("走订阅额度，不计入花费");
    expect(sub).not.toContain("Claude 估算");
    expect(panel("api_key")).toContain("Claude 估算");
  });

  it("因花费上限、任务单预算排队：写怎么放行，带去处的链接", () => {
    const capped = agent({ status: "queued", queuedReason: "cost_cap", dotId: "dot_1" });
    expect(statusNote(capped)).toContain("在 Dot 页“今天放行”“本月放行”，或者调高上限后接着跑");
    expect(queuedNextLink(capped)).toEqual({ href: "#/dots/dot_1", text: "去 Dot 页" });
    const noDot = agent({ status: "queued", queuedReason: "cost_cap", dotId: null });
    expect(statusNote(noDot)).toMatch(/^平台总的花费到了上限/);
    expect(queuedNextLink(noDot)?.href).toBe("#/settings/budget");
    const wo = agent({ status: "queued", queuedReason: "work_order_budget", workOrderId: "wo_1" });
    expect(statusNote(wo)).toBe("任务单的预算用完了，新的一轮在排队：在任务单页调高或清掉预算后接着跑");
    expect(queuedNextLink(wo)).toEqual({ href: "#/work-orders/wo_1", text: "去任务单调预算" });
    expect(queuedNextLink(agent({ status: "queued", queuedReason: "concurrency" }))).toBeNull();
    const out = panel("api_key", { ...capped, driver: "codex" });
    expect(out).toContain('<a class="link small" href="#/dots/dot_1">去 Dot 页</a>');
  });
});

describe("Agent 详情顶上的来历（审查 AG-3）", () => {
  it("外部程序建的单独一格“来历”，不和开始时间挤在一格里", () => {
    const a = agent({ createdViaTokenId: "tok_1", turnCount: 1, usage: null });
    const html = ssr((qc) => {
      qc.setQueryData(qk.agent("ag_1"), a);
      qc.setQueryData(qk.agentItems("ag_1"), items);
      qc.setQueryData(qk.agentTurns("ag_1"), emptyPage);
      qc.setQueryData(qk.apiTokens(), { items: [tokenView()], nextCursor: null });
    })(createElement(AgentDetail, { agentId: "ag_1" }));
    const sum = html.slice(html.indexOf("aw-sum"), html.indexOf("ag-meta"));
    expect(sum).toMatch(/<dt>来历<\/dt><dd><span class="ag-sum-wrap"><span class="via-token"[^>]*>由外部程序「笔记本上的 Claude Code」新建<\/span><\/span><\/dd>/);
    const start = sum.slice(sum.indexOf("<dt>开始</dt>"), sum.indexOf("<dt>来历</dt>"));
    expect(start).not.toContain("由外部程序");
  });
});
