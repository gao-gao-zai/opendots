// SPDX-License-Identifier: GPL-3.0-or-later
// 块 F（网页，m2-spec 8.2）的纯逻辑：外部链接只认 http/https、收件箱的回复和排序、新路由、和 contracts 核对的常量。
import { describe, expect, it } from "vitest";
import {
  INFO_TASK_TERMINAL,
  PATROL_MIN_INTERVAL_MIN as C_PATROL_MIN,
  PRESET_RANK as C_PRESET_RANK,
  TOOLSET_VERSION as C_TOOLSET_VERSION,
  WORK_ORDER_TERMINAL,
  cacheTtlMin as cCacheTtlMin,
  patrolIntervalProblem as cPatrolIntervalProblem,
  CACHE_TTL_MARGIN_MIN as C_MARGIN,
} from "@opendots/contracts";
import type { RequestKind } from "@opendots/contracts";
import { EXTERNAL_LINK_REL, safeHref } from "./externalLink.ts";
import { CACHE_TTL_MARGIN_MIN, PATROL_MIN_INTERVAL_MIN, cacheTtlMin, patrolIntervalCheck, patrolIntervalProblem } from "./patrol.ts";
import { DOT_PROPOSAL_DECLINE, REQUEST_KIND_ORDER, dotProposalOf, infoApprovalOf, responseUi, sortRequests } from "./requests.ts";
import { hrefFor, links, parseHash } from "./router.ts";
import type { Route } from "./router.ts";
import { INFO_TASK_DONE, PRESET_RANK, TOOLSET_VERSION, WORK_ORDER_DONE, agentArchiveBlock, isOldToolset } from "./status.ts";
import { request } from "../test/fixtures.ts";

describe("safeHref：外部内容里的链接", () => {
  it("http、https 规范化后做成链接", () => {
    expect(safeHref("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeHref("  HTTP://Example.COM  ")).toBe("http://example.com/");
  });

  it("别的协议一律当普通文字", () => {
    for (const s of [
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      " javascript:alert(1)",
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "ftp://example.com/x",
      "blob:https://example.com/x",
    ]) {
      expect(safeHref(s), s).toBeNull();
    }
  });

  it("相对地址、协议相对地址、空的都不做成链接", () => {
    for (const s of ["/settings", "#/settings/info", "//evil.example/x", "example.com", "", "   ", null, undefined]) {
      expect(safeHref(s), String(s)).toBeNull();
    }
    expect(safeHref(42 as unknown as string)).toBeNull();
  });

  it("外链不带来源页、拿不到 opener", () => {
    expect(EXTERNAL_LINK_REL.split(" ").sort()).toEqual(["noopener", "noreferrer"]);
  });
});

describe("和 contracts 核对的常量（网页只引类型，另写了一份）", () => {
  it("结束状态、工具集版本、预设高低、巡检下限一致", () => {
    expect([...WORK_ORDER_DONE].sort()).toEqual([...WORK_ORDER_TERMINAL].sort());
    expect([...INFO_TASK_DONE].sort()).toEqual([...INFO_TASK_TERMINAL].sort());
    expect(TOOLSET_VERSION).toBe(C_TOOLSET_VERSION);
    expect(PRESET_RANK).toEqual(C_PRESET_RANK);
    expect(PATROL_MIN_INTERVAL_MIN).toBe(C_PATROL_MIN);
    expect(CACHE_TTL_MARGIN_MIN).toBe(C_MARGIN);
  });

  it("缓存有效期和巡检间隔的判断和服务端是同一句", () => {
    for (const provider of ["anthropic", "Anthropic", "openai", "deepseek", "faux"]) {
      expect(cacheTtlMin({ provider })).toBe(cCacheTtlMin({ provider }));
      for (const n of [5, 25, 26, 55, 56, 90]) {
        expect(patrolIntervalProblem(n, { provider })).toBe(cPatrolIntervalProblem(n, { provider }));
      }
    }
  });
});

describe("patrolIntervalCheck：表单上当场的提示", () => {
  it("太短、超过缓存有效期是错误，模型不认识只提醒", () => {
    expect(patrolIntervalCheck(3, 15, { provider: "anthropic" })?.level).toBe("error");
    expect(patrolIntervalCheck(26, 15, { provider: "openai" })?.level).toBe("error");
    expect(patrolIntervalCheck(25, 15, { provider: "openai" })).toBeNull();
    expect(patrolIntervalCheck(Number.NaN, 15, { provider: "openai" })?.level).toBe("error");
    expect(patrolIntervalCheck(30, 15, { provider: "deepseek" })?.level).toBe("warn");
  });

  it("没设自己的间隔时按默认间隔核对，并说明是默认值的问题", () => {
    const c = patrolIntervalCheck(null, 40, { provider: "openai" });
    expect(c?.level).toBe("error");
    expect(c?.text).toContain("默认间隔");
    expect(patrolIntervalCheck(null, 15, { provider: "openai" })).toBeNull();
  });
});

describe("旧会话和归档", () => {
  it("工具集版本低于当前的是旧会话，没有会话的不算", () => {
    expect(isOldToolset(1)).toBe(true);
    expect(isOldToolset(TOOLSET_VERSION)).toBe(false);
    expect(isOldToolset(null)).toBe(false);
    expect(isOldToolset(undefined)).toBe(false);
  });

  it("只能归档空闲或排队的 Agent", () => {
    expect(agentArchiveBlock("idle")).toBeNull();
    expect(agentArchiveBlock("queued")).toBeNull();
    expect(agentArchiveBlock("stopped")).toBeNull();
    expect(agentArchiveBlock("running")).toMatch(/先停止/);
    expect(agentArchiveBlock("archived")).toMatch(/已经归档/);
  });
});

describe("收件箱：建新 Dot 的建议和联网信息搜集的批准", () => {
  it("dot_proposal 只有'不建'一个回复，可以附理由", () => {
    const ui = responseUi(request({ kind: "dot_proposal", responseCapability: "platform", agentId: null }));
    expect(ui.options.map((o) => [o.id, o.tone])).toEqual([[DOT_PROPOSAL_DECLINE, "reject"]]);
    expect(DOT_PROPOSAL_DECLINE).toBe("decline");
    expect(ui.allowText).toBe(true);
    expect(ui.textOnly).toBe(false);
    expect(ui.canRespond).toBe(true);
  });

  it("info_approval 默认批准、不批，服务端给了选项就用服务端的", () => {
    const ui = responseUi(request({ kind: "info_approval", responseCapability: "platform", agentId: null }));
    expect(ui.options.map((o) => [o.id, o.tone])).toEqual([
      ["approve", "approve"],
      ["reject", "reject"],
    ]);
    const custom = responseUi(request({ kind: "info_approval", responseCapability: "platform", options: [{ id: "approve", label: "可以" }] }));
    expect(custom.options.map((o) => o.label)).toEqual(["可以"]);
    expect(responseUi(request({ kind: "info_approval", status: "resolved" })).canRespond).toBe(false);
  });

  it("读建议的内容，缺的字段用标题和正文顶上", () => {
    const full = request({
      kind: "dot_proposal",
      title: "建议新建 Dot",
      body: "前端的单子太多",
      data: { name: "前端 Dot", charter: "管网页", projectIds: ["prj_1", 2, "prj_2"], reason: "单子太多" },
    });
    expect(dotProposalOf(full)).toEqual({ name: "前端 Dot", charter: "管网页", projectIds: ["prj_1", "prj_2"], reason: "单子太多" });
    expect(dotProposalOf(request({ kind: "dot_proposal", title: "建议新建 Dot", body: "理由", data: null }))).toEqual({
      name: "建议新建 Dot",
      charter: "",
      projectIds: [],
      reason: "理由",
    });
  });

  it("读联网批准的内容：问题全文、模式、来源名", () => {
    const r = request({
      kind: "info_approval",
      body: "（摘要）",
      data: { infoTaskId: "info_1", question: "查一下 X 的发布时间", mode: "web", sources: ["Brave", { label: "文档 MCP" }, { id: "src_2" }, 3] },
    });
    expect(infoApprovalOf(r)).toEqual({ infoTaskId: "info_1", question: "查一下 X 的发布时间", mode: "web", sources: ["Brave", "文档 MCP", "src_2"] });
    expect(infoApprovalOf(request({ kind: "info_approval", body: "问题", data: { mode: "other" } }))).toEqual({
      infoTaskId: null,
      question: "问题",
      mode: null,
      sources: [],
    });
  });

  it("阻塞的在前，再按种类，同类按时间；建新 Dot 的建议排最后", () => {
    const list = [
      request({ id: "p", kind: "dot_proposal", isBlocking: false, createdAt: "2026-11-15T09:00:00.000Z" }),
      request({ id: "q2", kind: "dot_question", isBlocking: false, createdAt: "2026-11-15T11:00:00.000Z" }),
      request({ id: "i", kind: "info_approval", isBlocking: false, createdAt: "2026-11-15T12:00:00.000Z" }),
      request({ id: "q1", kind: "dot_question", isBlocking: false, createdAt: "2026-11-15T10:00:00.000Z" }),
      request({ id: "a", kind: "agent_approval", isBlocking: true, createdAt: "2026-11-15T13:00:00.000Z" }),
    ];
    expect(sortRequests(list).map((r) => r.id)).toEqual(["a", "i", "q1", "q2", "p"]);
    expect(list[0]!.id).toBe("p"); // 不改原数组
  });

  it("每种请求都有排序位置，而且互不相同", () => {
    const kinds = Object.keys(REQUEST_KIND_ORDER) as RequestKind[];
    expect(new Set(kinds.map((k) => REQUEST_KIND_ORDER[k])).size).toBe(kinds.length);
    expect(Math.max(...kinds.map((k) => REQUEST_KIND_ORDER[k]))).toBe(REQUEST_KIND_ORDER.dot_proposal);
  });
});

describe("新路由", () => {
  const routes: Route[] = [
    { page: "hierarchy" },
    { page: "workOrders", workOrderId: null, filter: {} },
    { page: "workOrders", workOrderId: "wo_1", filter: { dotId: "dot_1", issuerDotId: "dot_c", origin: "dot", closed: "30d" } },
    { page: "info", infoTaskId: null, filter: { dotId: "dot_1", status: "running" } },
    { page: "info", infoTaskId: "info_1", filter: {} },
    { page: "agents", agentId: null, filter: { owner: "none" } },
    { page: "agents", agentId: null, filter: { dotId: "dot_1", untracked: "1" } },
    { page: "agents", agentId: null, filter: {}, creating: true },
    { page: "dots", dotId: null, sessionId: null, creating: true, create: { role: "chief" } },
    { page: "dots", dotId: null, sessionId: null, creating: true, create: { proposal: "req_9" } },
    { page: "settings", section: "patrol", itemId: null },
    { page: "settings", section: "info", itemId: null },
  ];

  it("生成的链接解析回同一个路由", () => {
    for (const r of routes) expect(parseHash(hrefFor(r)), hrefFor(r)).toEqual(r);
  });

  it("常用链接", () => {
    expect(links.hierarchy()).toBe("#/hierarchy");
    expect(links.workOrder("wo/1")).toBe("#/work-orders/wo%2F1");
    expect(links.infoTask("info_1")).toBe("#/info/info_1");
    expect(links.newAgent()).toBe("#/agents/new");
    expect(links.newDot({ proposal: "req_1" })).toBe("#/dots/new?proposal=req_1");
    expect(links.newDot({ role: "chief" })).toBe("#/dots/new?role=chief");
    expect(links.newDot()).toBe("#/dots/new");
    expect(links.agents({ owner: "none" })).toBe("#/agents?owner=none");
  });

  it("不认识的筛选值丢掉", () => {
    expect(parseHash("#/work-orders?origin=evil&closed=99d")).toEqual({ page: "workOrders", workOrderId: null, filter: {} });
    expect(parseHash("#/agents?owner=someone&untracked=yes")).toEqual({ page: "agents", agentId: null, filter: {} });
    expect(parseHash("#/dots/new?role=admin")).toEqual({ page: "dots", dotId: null, sessionId: null, creating: true });
  });
});
