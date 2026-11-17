// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 状态的写法（有等你处理的请求时说要你做什么）和任务单计划每一步的写法。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlanStep } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import { ServicesContext } from "../../api/services.ts";
import type { Services } from "../../api/services.ts";
import { agent, request } from "../../test/fixtures.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { PlanSteps } from "../work-orders/WorkOrderBits.tsx";
import { agentStatusView, pendingRequestOf, waitStepText } from "./agentState.ts";

describe("Agent 状态的写法", () => {
  const a = agent({ id: "ag_1", status: "waiting" });

  it("有等你处理的请求：按种类写，琥珀色，悬停留着原来的状态", () => {
    expect(agentStatusView(a, [request({ kind: "agent_approval" })])).toEqual({ kind: "wait", label: "等你批准", title: "Agent 状态：等待回复" });
    expect(agentStatusView(a, [request({ kind: "agent_question" })]).label).toBe("等你回答");
    const queued = agent({ id: "ag_1", status: "queued", queuedReason: "spawn_approval" });
    expect(agentStatusView(queued, [request({ kind: "spawn_approval" })])).toMatchObject({ kind: "wait", label: "等你批准派出" });
  });

  it("没有请求时照 Agent 的状态写；别的 Agent 的、处理过的请求不算", () => {
    expect(agentStatusView(a, [])).toEqual({ kind: "wait", label: "等待回复" });
    expect(agentStatusView(a, [request({ agentId: "ag_2" }), request({ id: "req_2", status: "answered" })]).label).toBe("等待回复");
    expect(agentStatusView(agent({ status: "running" }), []).label).toBe("运行中");
  });

  it("排队等你批准派出：请求还没读到也写等你批准派出", () => {
    const queued = agent({ id: "ag_9", status: "queued", queuedReason: "spawn_approval" });
    expect(agentStatusView(queued, [])).toMatchObject({ kind: "wait", label: "等你批准派出" });
    expect(agentStatusView(agent({ status: "queued", queuedReason: "concurrency" }), []).label).toBe("排队中");
  });

  it("同一个 Agent 有几条请求时按最早的那条；命令审批在计划里写等你批准一条命令", () => {
    const later = request({ id: "req_b", kind: "agent_question", createdAt: "2026-11-15T10:05:00.000Z" });
    const first = request({ id: "req_a", kind: "agent_approval", title: "运行 pnpm db:migrate", createdAt: "2026-11-15T10:01:00.000Z" });
    expect(pendingRequestOf("ag_1", [later, first])?.id).toBe("req_a");
    expect(waitStepText(first)).toBe("等你批准一条命令");
    expect(waitStepText(request({ kind: "agent_approval", title: "修改文件" }))).toBe("等你批准");
    expect(waitStepText(later)).toBe("等你回答");
  });
});

describe("任务单计划的每一步", () => {
  const step = (over: Partial<PlanStep> & Pick<PlanStep, "id" | "title" | "status">): PlanStep => ({ dependsOn: [], agentIds: [], notes: null, ...over });
  const plan = [
    step({ id: "s1", title: "摸清现有会话过期逻辑", status: "done", agentIds: ["ag_probe"] }),
    step({ id: "s2", title: "设计配置项和数据库迁移", status: "done", dependsOn: ["s1"] }),
    step({ id: "s3", title: "后端实现记住我并补测试", status: "in_progress", dependsOn: ["s2"], agentIds: ["ag_1"] }),
    step({ id: "s4", title: "登录页加复选框和文案", status: "pending", dependsOn: ["s3"] }),
  ];

  function render(status: "working" | "input_required", pending: ReturnType<typeof request>[], full = false): string {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    qc.setQueryData(qk.requests({ status: "pending" }), { items: pending, nextCursor: null });
    const never = () => new Promise<never>(() => {});
    const services = { api: { url: (p: string) => p, get: never, getText: never, post: never, command: never }, live: { isLive: () => true }, queryClient: qc } as unknown as Services;
    const wo = workOrder({ status, plan });
    const agents = [agent({ id: "ag_probe", title: "摸清会话过期逻辑", status: "completed" }), agent({ id: "ag_1", title: "实现记住我", status: "waiting" })];
    return renderToStaticMarkup(
      createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, createElement(PlanSteps, { wo, agents, full }))),
    );
  }

  it("负责的 Agent 在等你批准命令：那一步琥珀色，写等你批准一条命令", () => {
    const out = render("working", [request({ agentId: "ag_1", title: "运行 pnpm db:migrate --name add_remember_until" })]);
    expect(out).toMatch(/class="wo-step is-wait"[^]*等你批准一条命令/);
    // 第 3 步自己不再写"进行中"（第 4 步依赖的悬停提示里有，那是对的）
    const step3 = out.slice(out.indexOf('class="wo-step is-wait"'), out.indexOf('class="wo-step is-todo"'));
    expect(step3).not.toContain("进行中");
  });

  it("依赖只写在还没开始的步骤上，写成依赖第 3 步，悬停看标题和状态", () => {
    const out = render("working", []);
    expect(out.match(/依赖/g)?.length).toBe(1);
    expect(out).toContain("依赖第 3 步");
    expect(out).toContain('title="第 3 步「后端实现记住我并补测试」（进行中）"');
  });

  it("单子等你补充：正在做的那步写等你补充；详情页上 Agent 的状态按请求写、不重复", () => {
    const input = render("input_required", []);
    expect(input).toMatch(/class="wo-step is-wait"[^]*等你补充/);
    const full = render("working", [request({ agentId: "ag_1", title: "运行 pnpm test" })], true);
    expect(full).toContain("Agent「摸清会话过期逻辑」</a>（已汇报）");
    expect(full).not.toContain("Agent「实现记住我」</a>（");
  });
});
