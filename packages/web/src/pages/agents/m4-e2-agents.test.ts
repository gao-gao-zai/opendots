// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 的 E2 块（m4-spec 11.2）：派 Agent 的表单（条目、档位、模型）、Agent 详情和抽屉里的条目、档位、联网、
// 花费、经代理的模型调用、上下文的"约"，以及合并记录里的"不跑检查直接合并"。
// 纯函数直接测；表单、面板、合并记录用服务端渲染跑一遍（数据事先放进查询缓存，假的客户端不会被调用）。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AgentRuntime, DEFAULT_SETTINGS, DEEPSEEK_HARNESS_RUNTIME_ID } from "@opendots/contracts";
import type { Merge, SystemInfo, WorkOrder } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import { ServicesContext } from "../../api/services.ts";
import type { Services } from "../../api/services.ts";
import { agent } from "../../test/fixtures.ts";
import { MergeRow, awaitingSkipChecks, mergeSubject, shortBranch } from "../dots/drawer/rows.tsx";
import { indexWorkOrders } from "../dots/drawer/workOrderIndex.ts";
import { AgentForm } from "./AgentForm.tsx";
import { AgentPanel } from "./AgentPanel.tsx";
import { claudeCostText, hasContextUsage, proxyUsageText, showsContextUsage, usageText } from "./AgentBits.tsx";
import { AgentDetail } from "./AgentDetail.tsx";
import {
  EMPTY_AGENT_FORM,
  LEGACY_CODEX,
  agentCreateBody,
  agentFormIssues,
  chosenRuntime,
  levelChoices,
  levelNote,
  runtimeEfforts,
  runtimeModels,
  runtimeUsable,
  usableRuntimes,
} from "./agentForm.ts";

const AT = "2026-11-18T10:00:00.000Z";
const empty = { items: [], nextCursor: null };

function runtime(over: Partial<AgentRuntime> & Pick<AgentRuntime, "id" | "kind" | "name">): AgentRuntime {
  const { status, ...rest } = over;
  return AgentRuntime.parse({
    source: "builtin",
    enabled: true,
    accountId: `acc:${over.id}`,
    createdAt: AT,
    updatedAt: AT,
    ...rest,
    status: { state: "ready", ...status },
  });
}

const codex = runtime({ id: "rt:codex", kind: "codex", name: "codex", status: { state: "ready", version: "0.169.0", models: ["gpt-5.5"] } as AgentRuntime["status"] });
const dsh = runtime({
  id: DEEPSEEK_HARNESS_RUNTIME_ID,
  kind: "acp",
  name: "deepseek-harness",
  launch: { command: "dsh", args: ["--profile", "acp"] } as AgentRuntime["launch"],
  status: { state: "ready", models: ["deepseek-v4-pro", "deepseek-v4-flash"], efforts: [] } as unknown as AgentRuntime["status"],
});
const claude = runtime({ id: "rt:claude", kind: "claude", name: "claude", enabled: false });
const broken = runtime({ id: "rt_x", kind: "acp", name: "gemini", status: { state: "needs_auth" } as AgentRuntime["status"] });

function system(runtimes?: AgentRuntime[]): SystemInfo {
  return {
    version: "0.4.0",
    dataDir: "/tmp/od",
    platform: "linux",
    checks: { node: { version: "24", ok: true }, sqlite: { version: "3", fts5: true, trigram: true }, git: { version: "2", ok: true } },
    codex: { version: "0.169.0", loggedIn: true, models: ["gpt-5.5", "gpt-5.5-mini"], windowsSandbox: null, message: null },
    maxConcurrentAgents: 4,
    runningAgents: 0,
    ...(runtimes ? { runtimes } : {}),
  };
}

function setup(fill: (qc: QueryClient) => void = () => {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  qc.setQueryData(qk.projects(), empty);
  qc.setQueryData(qk.workspaces({}), empty);
  qc.setQueryData(qk.dots(), empty);
  qc.setQueryData(qk.requests({ status: "pending" }), empty);
  qc.setQueryData(qk.workOrders({}), empty);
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

describe("派 Agent 的表单：条目", () => {
  it("只列启用、可用的；unknown 不挡", () => {
    expect(runtimeUsable(codex)).toBe(true);
    expect(runtimeUsable(claude)).toBe(false);
    expect(runtimeUsable(broken)).toBe(false);
    expect(runtimeUsable(runtime({ id: "rt_u", kind: "acp", name: "u", status: { state: "unknown" } as AgentRuntime["status"] }))).toBe(true);
    expect(usableRuntimes([codex, claude, dsh, broken]).map((r) => r.id)).toEqual(["rt:codex", DEEPSEEK_HARNESS_RUNTIME_ID]);
    expect(usableRuntimes(undefined)).toEqual([]);
  });

  it("没选用设置里的默认条目，默认的不可用时用第一个可用的", () => {
    const list = [codex, dsh];
    expect(chosenRuntime(list, "", DEEPSEEK_HARNESS_RUNTIME_ID)?.id).toBe(DEEPSEEK_HARNESS_RUNTIME_ID);
    expect(chosenRuntime(list, "rt:codex", DEEPSEEK_HARNESS_RUNTIME_ID)?.id).toBe("rt:codex");
    expect(chosenRuntime(list, "", "rt:claude")?.id).toBe("rt:codex");
    expect(chosenRuntime([], "", "rt:codex")).toBeNull();
  });

  it("模型和思考强度换成条目的列表；Codex 没测出来时用 /system 的", () => {
    expect(runtimeModels(dsh, ["gpt-5.5"])).toEqual(["deepseek-v4-pro", "deepseek-v4-flash"]);
    expect(runtimeModels({ ...codex, status: { ...codex.status, models: [] } }, ["gpt-5.5"])).toEqual(["gpt-5.5"]);
    expect(runtimeModels(null, ["gpt-5.5"])).toEqual(["gpt-5.5"]);
    expect(runtimeEfforts(dsh)).toEqual([]);
    expect(runtimeEfforts(codex)).toContain("high");
  });

  it("请求体带上实际用的条目；老的后台不带", () => {
    const f = { ...EMPTY_AGENT_FORM, title: "t", brief: "b" };
    expect(agentCreateBody(f, "ws_1", DEEPSEEK_HARNESS_RUNTIME_ID).runtimeId).toBe(DEEPSEEK_HARNESS_RUNTIME_ID);
    expect("runtimeId" in agentCreateBody(f, "ws_1")).toBe(false);
  });

  it("没有可用的条目、这一档没法降时标出来", () => {
    const f = { ...EMPTY_AGENT_FORM, projectId: "prj_1", workspaceId: "ws_1", title: "t", brief: "b" };
    const ws = [{ id: "ws_1", projectId: "prj_1", status: "ready", kind: "project_root" }] as never;
    expect(agentFormIssues(f, ws, { runtimes: [claude], runtime: null })).toEqual([
      { field: "runtimeId", text: "没有可用的外部智能体：先在设置的外部智能体里启用一个" },
    ]);
    // 老的后台：不查条目
    expect(agentFormIssues(f, ws, { runtimes: undefined, runtime: null })).toEqual([]);
    // 其他 ACP 条目只支持完全访问：只读没有更严的可降
    const other = runtime({ id: "rt_o", kind: "acp", name: "other", launch: { command: "x" } as AgentRuntime["launch"] });
    expect(agentFormIssues({ ...f, preset: "read_only" }, ws, { runtimes: [other], runtime: other }).map((x) => x.field)).toEqual(["preset"]);
  });
});

describe("派 Agent 的表单：档位", () => {
  it("Codex 不支持每步审批，降为只读；约束强度按实际那一档写", () => {
    const c = levelChoices(LEGACY_CODEX, false);
    expect(c.map((x) => [x.level, x.supported, x.actual])).toEqual([
      ["read_only", true, "read_only"],
      ["ask", false, "read_only"],
      ["workspace_write", true, "workspace_write"],
      ["full_access", true, "full_access"],
    ]);
    expect(c[1]!.enforcement).toBe("写的范围有系统沙箱，断网，能拒绝读取");
    expect(levelChoices(LEGACY_CODEX, true)[0]!.enforcement).toBe("写的范围有系统沙箱，能联网，能拒绝读取");
  });

  it("dsh 关不住网也挡不住读；Claude 四档都支持", () => {
    expect(levelChoices(dsh, false)[0]!.enforcement).toBe("写的范围有系统沙箱，能联网，挡不住读文件");
    expect(levelChoices(claude, false).every((x) => x.supported)).toBe(true);
    expect(levelChoices(claude, false)[1]!.enforcement).toBe("写的范围靠 Claude 自己的权限规则，没有系统隔离，断网只挡得住网页工具，命令能联网，拒绝读取只拦得住一部分");
  });

  it("约束强度只写一次：选了的写那一档的（降过档的是降到的那一档）；没选、各档一样的写那一句", () => {
    expect(levelNote(levelChoices(dsh, false), "ask")).toBe("写的范围有系统沙箱，能联网，挡不住读文件");
    expect(levelNote(levelChoices(LEGACY_CODEX, false), "full_access")).toBe("写不受限，能联网，挡不住读文件");
    expect(levelNote(levelChoices(claude, false), null)).toContain("写的范围靠 Claude 自己的权限规则");
    expect(levelNote([{ level: "read_only", enforcement: "甲" }, { level: "workspace_write", enforcement: "乙" }], null)).toBeNull();
  });

  it("其他 ACP 条目没填的档位不支持，也没有更严的可降", () => {
    const other = runtime({ id: "rt_o", kind: "acp", name: "other", launch: { command: "x" } as AgentRuntime["launch"] });
    const c = levelChoices(other, false);
    expect(c[0]).toEqual({ level: "read_only", supported: false, actual: null, enforcement: null });
    expect(c[3]!.actual).toBe("full_access");
  });

  it("表单列出可用的条目、默认的条目，档位标出降为只读和约束强度", () => {
    const render = setup((qc) => {
      qc.setQueryData(qk.system(), system([codex, claude, dsh, broken]));
      qc.setQueryData(qk.settings(), { ...DEFAULT_SETTINGS, agents: { ...DEFAULT_SETTINGS.agents, defaultRuntime: DEEPSEEK_HARNESS_RUNTIME_ID } });
    });
    const html = render(createElement(AgentForm));
    expect(html).toContain(">智能体</label>");
    expect(html).toContain('<option value="rt:codex">codex</option>');
    expect(html).toContain(`<option value="${DEEPSEEK_HARNESS_RUNTIME_ID}" selected="">deepseek-harness</option>`);
    expect(html).not.toContain(">claude</option>");
    expect(html).not.toContain(">gemini</option>");
    expect(html).toContain("降为只读");
    // 约束强度在整列下面只写一次，降档也只靠标签说一次
    expect(html.match(/写的范围有系统沙箱，能联网，挡不住读文件/g)).toHaveLength(1);
    expect(html).toContain("在「deepseek-harness」上：写的范围有系统沙箱，能联网，挡不住读文件");
    expect(html).not.toContain("实际按只读");
    expect(html).not.toContain("请求 每步审批");
    // dsh 在这一档关不住网：联网开关开着、不能点
    expect(html).toContain("这个智能体在这一档关不住网");
    expect(html).toContain('role="switch" aria-checked="true" aria-label="允许联网" disabled=""');
    expect(html).toContain("deepseek-v4-flash");
    expect(html).not.toContain("的模型列表");
    // dsh 没有思考强度可选
    expect(html).not.toContain("推理强度");
  });

  it("老的后台没有 runtimes：不画条目下拉框，模型用 Codex 的", () => {
    const render = setup((qc) => qc.setQueryData(qk.system(), system()));
    const html = render(createElement(AgentForm));
    expect(html).not.toContain(">智能体</label>");
    expect(html).toContain("gpt-5.5-mini");
    expect(html).toContain("推理强度");
  });
});

describe("Agent 详情：条目、档位、联网、用量", () => {
  it("上下文：能力说是估算的、或者这一次是估算的标约；不报的不显示", () => {
    const acp = agent({ usage: { contextTokens: 9_600, totalTokens: null, window: 128_000, isEstimate: true } });
    expect(usageText({ ...acp, capabilities: { ...acp.capabilities, usage: { reportsContextUsage: "estimated" } } })).toBe("约 9.6k / 128k");
    expect(usageText({ ...acp, usage: { ...acp.usage!, isEstimate: false } })).toBe("9.6k / 128k");
    expect(usageText(acp)).toBe("约 9.6k / 128k");
    expect(showsContextUsage({ capabilities: { ...acp.capabilities, usage: { reportsContextUsage: "none" } } })).toBe(false);
    expect(showsContextUsage(acp)).toBe(true);
    expect(hasContextUsage(acp)).toBe(true);
    expect(hasContextUsage({ ...acp, usage: null })).toBe(false);
  });

  it("Claude 估算的花费只给 Claude；经代理的模型调用写成一格", () => {
    expect(claudeCostText({ driver: "claude", costUsd: 0.4231 })).toBe("$0.42");
    expect(claudeCostText({ driver: "claude", costUsd: null })).toBeNull();
    expect(claudeCostText({ driver: "acp", costUsd: 1 })).toBeNull();
    const t = proxyUsageText({ requests: 12, inputTokens: 40_000, outputTokens: 3_100, cacheCreationInputTokens: 1_000, cacheReadInputTokens: 4_200 });
    expect(t.text).toBe("12 次 · 入 45k · 出 3.1k");
    expect(t.title).toContain("缓存读 4.2k");
  });

  it("抽屉的 Agent 面板写条目名字、请求和实际的档位、实际联网、花费", () => {
    const a = agent({
      id: "ag_9",
      driver: "claude",
      runtimeId: "rt:claude",
      preset: "read_only",
      levelRequested: "ask",
      network: false,
      effectiveNetwork: true,
      costUsd: 0.5,
      usage: { contextTokens: 9000, totalTokens: null, window: 200_000, isEstimate: false },
    });
    const render = setup((qc) => {
      qc.setQueryData(qk.system(), system([codex, { ...claude, enabled: true }]));
      qc.setQueryData(qk.agent("ag_9"), a);
      qc.setQueryData(qk.agentItems("ag_9"), { pages: [empty], pageParams: [null] });
      qc.setQueryData(qk.agentTurns("ag_9"), empty);
      qc.setQueryData(["agentModelUsage", "ag_9"], { agentId: "ag_9", usage: { requests: 3, inputTokens: 1200, outputTokens: 300, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 } });
    });
    const html = render(createElement(AgentPanel, { agentId: "ag_9" }));
    expect(html).toContain(">claude</span>");
    // 实际的档位在前，请求的另起一行
    expect(html).toContain("<span>只读</span>");
    expect(html).toContain("请求的是每步审批");
    expect(html).toContain("联网开关关着，但这个智能体在这一档关不住网");
    // 用量是几行普通的名字和值，不画格子
    expect(html).not.toContain('class="stat"');
    expect(html).toContain("<dt>花费</dt>");
    expect(html).toContain("$0.50");
    expect(html).toContain("Claude 估算");
    expect(html).toContain("3 次 · 入 1.2k · 出 300");
  });

  it("一轮都没跑的不画用量", () => {
    const a = agent({ id: "ag_8", status: "queued", queuedReason: "spawn_approval", turnCount: 0, usage: null, driver: "acp" });
    const render = setup((qc) => {
      qc.setQueryData(qk.agent("ag_8"), a);
      qc.setQueryData(qk.agentItems("ag_8"), { pages: [empty], pageParams: [null] });
      qc.setQueryData(qk.agentTurns("ag_8"), empty);
    });
    const html = render(createElement(AgentPanel, { agentId: "ag_8" }));
    expect(html).not.toContain(">用量<");
  });

  it("概况卡片两行：智能体和权限并成一格；没有上下文的数不画那一格；花费收进详细信息", () => {
    const a = agent({
      id: "ag_7",
      driver: "claude",
      runtimeId: "rt:claude",
      preset: "read_only",
      levelRequested: "ask",
      effectiveNetwork: true,
      costUsd: 0.5,
      usage: null,
    });
    const render = setup((qc) => {
      qc.setQueryData(qk.system(), system([{ ...claude, enabled: true }]));
      qc.setQueryData(qk.agent("ag_7"), a);
      qc.setQueryData(qk.agentItems("ag_7"), { pages: [empty], pageParams: [null] });
      qc.setQueryData(qk.agentTurns("ag_7"), empty);
      qc.setQueryData(qk.requests({ status: "pending" }), empty);
    });
    const html = render(createElement(AgentDetail, { agentId: "ag_7" }));
    const sum = html.slice(html.indexOf("aw-sum"), html.indexOf("ag-meta"));
    expect(sum.match(/class="aw-sum-cell"/g)).toHaveLength(5);
    expect(sum).toContain("<dt>智能体 · 权限</dt>");
    expect(sum).toContain("请求的是每步审批");
    expect(sum).not.toContain("上下文");
    expect(sum).not.toContain("$0.50");
    expect(html.slice(html.indexOf("ag-meta"))).toContain("$0.50");
  });
});

describe("合并：不跑检查直接合并", () => {
  const merge = (over: Partial<Merge> = {}): Merge => ({
    id: "mrg_1",
    projectId: "prj_1",
    dotId: "dot_1",
    workOrderId: null,
    sourceBranch: "opendots/wo_1-remember-me",
    targetBranch: "main",
    status: "blocked",
    oldTarget: null,
    mergeCommit: null,
    tree: null,
    conflictFiles: [],
    checkRunId: null,
    tempWorkspaceId: null,
    checkedOutAt: null,
    attempt: 1,
    message: "没有合并：本机没有装 Codex……你不能代用户点；需要的话用 ask_user 跟用户说明。",
    createdAt: AT,
    updatedAt: AT,
    checkSkip: "awaiting_user",
    ...over,
  });

  it("只在停在 blocked、等你点的时候给按钮", () => {
    expect(awaitingSkipChecks(merge())).toBe(true);
    expect(awaitingSkipChecks(merge({ checkSkip: "user_approved", status: "queued" }))).toBe(false);
    expect(awaitingSkipChecks(merge({ checkSkip: null }))).toBe(false);
  });

  it("标题写任务单的编号和标题，不写平台起的分支名；没挂任务单的写分支名的最后一段", () => {
    // 编号和标题只看 id、标题、创建时间
    const wo = { id: "wo_a", title: "导入招商银行 CSV 流水", createdAt: AT } as WorkOrder;
    const idx = indexWorkOrders([wo]);
    expect(mergeSubject({ workOrderId: "wo_a", sourceBranch: "opendots/wo_a-docs" }, idx)).toEqual({
      num: "#1",
      title: "导入招商银行 CSV 流水",
      phrase: "任务单 #1「导入招商银行 CSV 流水」的改动",
    });
    expect(shortBranch("opendots/wo_01a1e45f-8886-7000-a7b0-d1ab8f859d9e-docs-cmb")).toBe("docs-cmb");
    expect(shortBranch("feature/login")).toBe("login");
    expect(mergeSubject({ workOrderId: null, sourceBranch: "opendots/wo_01a1e45f-8886-7000-a7b0-d1ab8f859d9e-docs-cmb" }, idx).phrase).toBe("分支 docs-cmb");
    const render = setup((qc) => qc.setQueryData(qk.workOrders({}), { items: [wo], nextCursor: null }));
    const html = render(createElement(MergeRow, { m: merge({ workOrderId: "wo_a" }) }));
    expect(html).toContain("导入招商银行 CSV 流水");
    expect(html).toContain("合进 main");
    // 完整的分支名只在悬停提示里
    expect(html).toContain('title="opendots/wo_1-remember-me → main"');
    expect(html.replace(/title="[^"]*"/g, "")).not.toContain("opendots/");
  });

  it("写一句没有沙箱，换掉写给 Dot 的那段话", () => {
    const render = setup();
    const html = render(createElement(MergeRow, { m: merge() }));
    expect(html).toContain("不跑检查直接合并</button>");
    expect(html).toContain("合并前的检查没有沙箱可用");
    expect(html).not.toContain("你不能代用户点");
    const plain = render(createElement(MergeRow, { m: merge({ checkSkip: null, message: "合并检查失败" }) }));
    expect(plain).not.toContain("不跑检查直接合并");
    expect(plain).toContain("合并检查失败");
  });
});
