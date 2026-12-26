// SPDX-License-Identifier: GPL-3.0-or-later
// 块 F：几个新页面和卡片用服务端渲染跑一遍（node 环境，没有浏览器）：不崩，关键的文字、链接、按钮都在。
// 数据事先放进查询缓存，假的 REST 客户端不会被调用（服务端渲染不发请求）。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type { DotListItem, Settings } from "@opendots/contracts";
import { qk } from "./api/keys.ts";
import { workOrderBoardKey } from "./api/workOrderBoard.ts";
import { ServicesContext } from "./api/services.ts";
import type { Services } from "./api/services.ts";
import { RequestCard } from "./components/RequestCard.tsx";
import { AgentsPage } from "./pages/agents/AgentsPage.tsx";
import { DotBanners } from "./pages/dots/DotHeader.tsx";
import { DotForm } from "./pages/dots/DotForm.tsx";
import { DotSidePanel } from "./pages/dots/DotSidePanel.tsx";
import { HierarchyPage } from "./pages/hierarchy/HierarchyPage.tsx";
import { InfoPage } from "./pages/info/InfoPage.tsx";
import { InfoSettings } from "./pages/settings/InfoSettings.tsx";
import { PatrolSettings } from "./pages/settings/PatrolSettings.tsx";
import { WorkOrdersPage } from "./pages/work-orders/WorkOrdersPage.tsx";
import { DOT_MODEL, agent, dot, request } from "./test/fixtures.ts";
import { dotMail, dotSession, hDot, hierarchy, infoTask, logEntry, workOrder } from "./test/m2-f-fixtures.ts";

const empty = { items: [], nextCursor: null };

function setup(fill: (qc: QueryClient) => void = () => {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  qc.setQueryData(qk.dots(), empty);
  qc.setQueryData(qk.projects(), empty);
  qc.setQueryData(qk.requests({ status: "pending" }), empty);
  qc.setQueryData(qk.notifications({ status: "unread" }), empty);
  fill(qc);
  const never = () => new Promise<never>(() => {});
  const services = {
    api: { url: (p: string) => p, get: never, getText: never, post: never, command: never },
    live: { isLive: () => true },
    queryClient: qc,
  } as unknown as Services;
  return (el: ReactElement) =>
    renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, el)));
}

const listItem = (over: Partial<DotListItem> = {}): DotListItem => ({ ...dot(), toolsetVersion: 2, compactionTrigger: null, contextWindow: 128_000, ...over });

describe("收件箱的卡片", () => {
  it("建新 Dot 的建议：按建议创建打开预填的表单，另有'不建'", () => {
    const render = setup();
    const r = request({
      kind: "dot_proposal",
      responseCapability: "platform",
      agentId: null,
      isBlocking: false,
      title: "建议新建 Dot",
      data: { name: "后端 Dot", charter: "管接口", projectIds: [], reason: "接口的单子多" },
    });
    const out = render(createElement(RequestCard, { request: r }));
    expect(out).toContain('href="#/dots/new?proposal=req_1"');
    expect(out).toContain("按建议创建");
    expect(out).toContain("不建");
    expect(out).toContain("后端 Dot");
    expect(out).toContain("接口的单子多");
  });

  it("联网信息搜集的批准：问题全文（请求正文）按纯文本显示，搜索来源和 MCP 服务分开列", () => {
    const render = setup();
    // core 的 info.start 写的形状：标题、正文是问题，data 是 { infoTaskId, mode, searchSources, mcpServers }。
    const r = request({
      kind: "info_approval",
      responseCapability: "platform",
      agentId: null,
      title: "批准联网信息搜集：前端 Dot",
      body: "查 <b>X</b> 的版本",
      options: [
        { id: "approve", label: "批准" },
        { id: "reject", label: "不批准" },
      ],
      data: { infoTaskId: "info_1", mode: "web", searchSources: ["Brave"], mcpServers: ["文档 MCP"] },
    });
    const out = render(createElement(RequestCard, { request: r }));
    expect(out).toContain("查 &lt;b&gt;X&lt;/b&gt; 的版本");
    expect(out).not.toContain("<b>X</b>");
    expect(out).toContain("搜索来源");
    expect(out).toContain("Brave");
    expect(out).toContain("MCP 服务");
    expect(out).toContain("文档 MCP");
    expect(out).not.toContain("当前设置里启用的");
    expect(out).toContain('href="#/info/info_1"');
    expect(out).toContain("批准");
    expect(out).toContain("不批准");
  });

  it("联网信息搜集的批准：请求里没带来源列表时，标明列的是当前设置里启用的", () => {
    const render = setup();
    const r = request({ kind: "info_approval", responseCapability: "platform", agentId: null, body: "问题", data: { infoTaskId: "info_1", mode: "web" } });
    expect(render(createElement(RequestCard, { request: r }))).toContain("当前设置里启用的");
  });
});

describe("旧会话的横幅", () => {
  it("M1 留下的会话提示新开会话，总 Dot 在那之前不能给它下单、发消息", () => {
    const render = setup();
    const out = render(createElement(DotBanners, { dot: dot(), current: dotSession({ toolsetVersion: 1 }) }));
    expect(out).toContain("新开会话之前，总 Dot 不能给它下单、发消息");
    expect(out).toContain("新开会话");
    const fresh = render(createElement(DotBanners, { dot: dot(), current: dotSession({ toolsetVersion: 2 }) }));
    expect(fresh).not.toContain("里程碑 1 留下的会话");
  });
});

describe("新建总 Dot", () => {
  it("还没有总 Dot 时能建，并提示可以设日花费上限", () => {
    const out = setup()(createElement(DotForm, { create: { role: "chief" } }));
    expect(out).toContain("新建总 Dot");
    expect(out).toContain("日花费上限");
    expect(out).not.toContain("已经有总 Dot 了");
  });

  it("已经有总 Dot 时不让再建", () => {
    const render = setup((qc) => qc.setQueryData(qk.dots(), { items: [listItem({ id: "dot_c", name: "总 Dot", role: "chief" })], nextCursor: null }));
    expect(render(createElement(DotForm, { create: { role: "chief" } }))).toContain("已经有总 Dot 了");
  });
});

describe("层级视图和任务单看板", () => {
  it("你 → 总 Dot → 专业 Dot，另有你直接建的 Agent", () => {
    const h = hierarchy({
      specialists: [
        hDot({
          workOrders: [{ id: "wo_1", title: "修登录页", status: "working", origin: "dot", dotId: "dot_1", issuerDotId: "dot_c" }],
          agents: [{ id: "ag_1", title: "读代码", status: "running", workOrderId: "wo_1", untracked: false }],
        }),
      ],
      unownedAgents: [{ id: "ag_2", title: "我自己的", status: "idle", workOrderId: null, untracked: false }],
    });
    const out = setup((qc) => qc.setQueryData(qk.hierarchy(), h))(createElement(HierarchyPage));
    for (const s of ["总 Dot", "前端 Dot", "修登录页", "读代码", "你直接建的 Agent", "我自己的"]) expect(out, s).toContain(s);
    expect(out).toContain('href="#/work-orders/wo_1"');
  });

  it("专业 Dot 下没挂单的分两组：交接过来的在'未挂任务单'，Dot 没挂单派的在'没有任务单'", () => {
    const h = hierarchy({
      specialists: [
        hDot({
          agents: [
            { id: "ag_h", title: "交过来的", status: "idle", workOrderId: null, untracked: true },
            { id: "ag_o", title: "自己派的", status: "running", workOrderId: null, untracked: false },
          ],
        }),
      ],
    });
    const out = setup((qc) => qc.setQueryData(qk.hierarchy(), h))(createElement(HierarchyPage));
    const untracked = out.indexOf(">未挂任务单<");
    const none = out.indexOf(">没有任务单<");
    expect(untracked).toBeGreaterThan(-1);
    expect(none).toBeGreaterThan(untracked);
    expect(out.indexOf("交过来的")).toBeGreaterThan(untracked);
    expect(out.indexOf("交过来的")).toBeLessThan(none);
    expect(out.indexOf("自己派的")).toBeGreaterThan(none);
  });

  it("看板按状态分栏", () => {
    const list = [workOrder({ id: "wo_1", status: "submitted", title: "待接受的单" }), workOrder({ id: "wo_2", status: "input_required", title: "要补充的单" })];
    const render = setup(qc => {
      qc.setQueryData(qk.workOrderIndex(), { items: list.map(({ id, title, createdAt }) => ({ id, title, createdAt })), nextCursor: null });
      qc.setQueryData(workOrderBoardKey({ tab: "all", closed: "7d", q: "", limit: 40 }), {
        items: list.map(w => ({ id: w.id, title: w.title, dotId: w.dotId, status: w.status, createdAt: w.createdAt,
          updatedAt: w.updatedAt, deadline: w.deadline, closedAt: w.closedAt, origin: w.origin, issuerDotId: w.issuerDotId,
          stall: { count: w.stall.count, level: w.stall.level }, managed: null, progress: { done: 0, total: 0, kind: "plan" } })),
        nextCursor: null, total: 2, counts: { all: 2, submitted: 1, working: 0, input_required: 1, done: 0 }, asOf: "",
      });
    });
    const out = render(createElement(WorkOrdersPage, { route: { page: "workOrders", workOrderId: null, filter: {} } }));
    for (const s of ["待接受", "进行中", "需要补充信息", "已结束", "待接受的单", "要补充的单"]) expect(out, s).toContain(s);
  });
});

describe("新的设置分区", () => {
  it("信息搜集：MCP 工具勾选的说明、联网要批准的开关、代理时的提醒", () => {
    const s: Settings = {
      ...DEFAULT_SETTINGS,
      info: {
        ...DEFAULT_SETTINGS.info,
        searchSources: [{ id: "src_1", kind: "brave", label: "Brave", baseUrl: null, apiKeySecret: "brave_key", enabled: true }],
        mcpServers: [{ id: "mcp_1", label: "文档", url: "https://mcp.example.com/mcp", tokenSecret: null, allowedTools: [], enabled: true }],
      },
    };
    const out = setup((qc) => qc.setQueryData(qk.settings(), s))(createElement(InfoSettings));
    expect(out).toContain("勾选即表示你确认它没有副作用；勾选的工具能把参数发给对方");
    expect(out).toContain("联网信息搜集要我批准");
    expect(out).toContain("走代理时抓取的内网防护是尽力而为");
    expect(out).toContain("列出工具");
    expect(out).toContain("试搜");
  });

  it("巡检：默认间隔和不合的 Dot", () => {
    const render = setup((qc) =>
      qc.setQueryData(qk.dots(), { items: [listItem({ name: "甲", model: { ...DOT_MODEL, provider: "deepseek" } })], nextCursor: null }),
    );
    const out = render(createElement(PatrolSettings));
    expect(out).toContain("默认间隔（分钟）");
    expect(out).toContain("Dot 之间的限频和总闸");
    expect(out).toContain("不确定这些 Dot 的模型缓存多久：甲");
  });
});

describe("专业 Dot 的右栏", () => {
  const panel = (agents: ReturnType<typeof agent>[]) =>
    setup((qc) => {
      qc.setQueryData(qk.workOrders({ dotId: "dot_1" }), empty);
      qc.setQueryData(qk.agents({ dotId: "dot_1" }), { items: agents, nextCursor: null });
      qc.setQueryData(qk.merges({}), empty);
      qc.setQueryData(qk.dotMails({ dotId: "dot_1" }), empty);
      qc.setQueryData(qk.infoTasks({ dotId: "dot_1" }), empty);
    })(createElement(DotSidePanel, { dotId: "dot_1" }));

  it("只有未挂任务单的 Agent 时，不说'没有在用的 Agent'", () => {
    const out = panel([agent({ id: "ag_9", workOrderId: null, takenOverAt: "2026-11-15T09:00:00.000Z", title: "接管来的" })]);
    expect(out).toContain("未挂任务单的 Agent");
    expect(out).toContain("接管来的");
    expect(out).not.toContain("没有在用的 Agent");
    expect(out).toContain("没有挂在任务单上的 Agent");
  });

  it("Dot 自己没挂单派的（没有 takenOverAt）留在 Agent 一栏，不列进'未挂任务单的 Agent'", () => {
    const out = panel([agent({ id: "ag_8", workOrderId: null, takenOverAt: null, createdBy: "dot", title: "自己派的" })]);
    expect(out).toContain("自己派的");
    expect(out).not.toContain("未挂任务单的 Agent");
  });

  it("一个 Agent 都没有时照旧写'没有在用的 Agent'", () => {
    const out = panel([]);
    expect(out).toContain("没有在用的 Agent");
    expect(out).not.toContain("未挂任务单的 Agent");
  });
});

describe("Agent 列表和新建 Agent", () => {
  it("没有 Dot 的 Agent 归属写'你'；交接过来、没挂单的标出来，Dot 自己没挂单派的不标", () => {
    const list = [
      agent({ id: "ag_1", dotId: null, workOrderId: null, title: "我自己的" }),
      agent({ id: "ag_2", dotId: "dot_1", workOrderId: null, takenOverAt: "2026-11-15T09:00:00.000Z", title: "Dot 的" }),
      agent({ id: "ag_3", dotId: "dot_1", workOrderId: null, takenOverAt: null, createdBy: "dot", title: "Dot 派的" }),
    ];
    const render = setup((qc) => {
      qc.setQueryData(qk.agents({}), { items: list, nextCursor: null });
      qc.setQueryData(qk.dots(), { items: [listItem()], nextCursor: null });
    });
    const out = render(createElement(AgentsPage, { route: { page: "agents", agentId: null, filter: {} } }));
    expect(out).toContain('title="没有 Dot，你直接管">你<');
    expect(out).toContain('title="归这个 Dot 管">前端 Dot<');
    // 标签只出现一次：只给 ag_2（交接过来的）；ag_3 是 Dot 自己没挂单派的。
    expect(out.split(">未挂任务单</span>").length - 1).toBe(1);
    const tag = out.indexOf(">未挂任务单</span>");
    expect(tag).toBeGreaterThan(out.indexOf("Dot 的<"));
    expect(tag).toBeLessThan(out.indexOf("Dot 派的<"));
    expect(out).toContain('href="#/agents/new"');
  });

  it("Agent 详情的任务单一栏：交接过来、没挂单的标'未挂任务单'，Dot 自己没挂单派的写'没有任务单'，没有 Dot 的写'—'", () => {
    const detail = (a: ReturnType<typeof agent>) => {
      const out = setup((qc) => {
        qc.setQueryData(qk.agents({}), { items: [a], nextCursor: null });
        qc.setQueryData(qk.agent(a.id), a);
      })(createElement(AgentsPage, { route: { page: "agents", agentId: a.id, filter: {} } }));
      const at = out.indexOf("<dt>任务单</dt>");
      expect(at).toBeGreaterThan(-1);
      return out.slice(at, out.indexOf("</dd>", at) + 5);
    };
    expect(detail(agent({ id: "ag_h", dotId: "dot_1", workOrderId: null, takenOverAt: "2026-11-15T09:00:00.000Z" }))).toContain(">未挂任务单</span>");
    const own = detail(agent({ id: "ag_o", dotId: "dot_1", workOrderId: null, takenOverAt: null, createdBy: "dot" }));
    expect(own).toContain("没有任务单");
    expect(own).not.toContain("未挂任务单");
    expect(detail(agent({ id: "ag_u", dotId: null, workOrderId: null }))).toContain("<dd>—</dd>");
  });

  it("新建 Agent 的表单：提交就是批准", () => {
    const out = setup((qc) => qc.setQueryData(qk.agents({}), empty))(
      createElement(AgentsPage, { route: { page: "agents", agentId: null, filter: {}, creating: true } }),
    );
    expect(out).toContain("提交表单就是批准");
    expect(out).toContain("新开 worktree");
  });
});

describe("任务单详情", () => {
  it("来源、下单方、验收标准、截止、结果、待决策、转交的报告、Dot 消息都在", () => {
    const wo = workOrder({
      id: "wo_1",
      origin: "dot",
      issuerDotId: "dot_c",
      trigger: "other",
      status: "partially_completed",
      acceptanceCriteria: "登录后跳到首页",
      deadline: "2026-11-20T00:00:00.000Z",
      result: "按钮修好了，跳转还没做",
      decisionsNeeded: ["要不要保留旧的登录页"],
      forwardedReports: [{ agentId: "ag_1", turnId: "turn_1" }],
      closedAt: "2026-11-15T11:00:00.000Z",
    });
    const render = setup((qc) => {
      qc.setQueryData(qk.workOrders({}), { items: [wo], nextCursor: null });
      qc.setQueryData(qk.workOrder("wo_1"), { ...wo, agents: [agent({ workOrderId: "wo_1" })], infoTasks: [], dotMails: [dotMail({ workOrderId: "wo_1", title: "跳转用哪个路由" })] });
      qc.setQueryData(qk.dots(), { items: [listItem(), listItem({ id: "dot_c", name: "总 Dot", role: "chief" })], nextCursor: null });
    });
    const out = render(createElement(WorkOrdersPage, { route: { page: "workOrders", workOrderId: "wo_1", filter: {} } }));
    for (const s of ["验收标准", "登录后跳到首页", "截止", "按钮修好了，跳转还没做", "要不要保留旧的登录页", "原样转交的报告（1）", "跳转用哪个路由", "总 Dot"]) {
      expect(out, s).toContain(s);
    }
  });
});

describe("信息搜集页", () => {
  it("来源只认 http/https，发出去的内容单列", () => {
    const t = infoTask({
      status: "completed",
      completedAt: "2026-11-15T10:05:00.000Z",
      result: {
        summary: "<script>alert(1)</script>结论",
        findings: [{ claim: "X 在 2025 年发布", sourceRefs: [1, 2] }],
        sources: [
          { n: 1, kind: "url", ref: "https://example.com/x", title: "官网" },
          { n: 2, kind: "url", ref: "javascript:alert(1)", title: "坏链接" },
        ],
        gaps: [],
        submitted: true,
        truncated: false,
      },
    });
    const render = setup((qc) => {
      qc.setQueryData(qk.infoTasks({}), { items: [t], nextCursor: null });
      qc.setQueryData(qk.infoTask("info_1"), t);
      qc.setQueryData(qk.infoLog("info_1"), {
        pages: [{ items: [logEntry({ seq: 1, params: { query: "X 发布时间" } }), logEntry({ seq: 2, tool: "fetch_url", params: { url: "https://example.com/x" } })], nextCursor: null }],
        pageParams: [null],
      });
    });
    const out = render(createElement(InfoPage, { route: { page: "info", infoTaskId: "info_1", filter: {} } }));
    expect(out).toContain('href="https://example.com/x"');
    expect(out).not.toContain('href="javascript:');
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;script&gt;");
    expect(out).toContain("X 发布时间");
    expect(out).toContain("搜索词");
  });
});
