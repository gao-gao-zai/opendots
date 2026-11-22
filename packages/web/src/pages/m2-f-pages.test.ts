// SPDX-License-Identifier: GPL-3.0-or-later
// 块 F：各页面的纯函数——任务单看板、信息搜集页、新建 Agent、交给 Dot 接管、Dot 表单（总 Dot、照建议建、巡检间隔）、
// 设置的分区保存、巡检和信息搜集的设置、MCP 工具的勾选。
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, MAIL_MAX_DEPTH_RANGE, PENDING_PROPOSALS_MAX_RANGE, Settings as SettingsSchema } from "@opendots/contracts";
import type { DotListItem, McpAllowedTool, Settings } from "@opendots/contracts";
import { agent, dot, workspace } from "../test/fixtures.ts";
import { infoTask, logEntry, workOrder } from "../test/m2-f-fixtures.ts";
import { patrolIntervalProblem } from "../lib/patrol.ts";
import {
  EMPTY_AGENT_FORM,
  agentCreateBody,
  agentFormProblems,
  parseLines,
  resultId,
  selectableWorkspaces,
  workspaceCreateBody,
} from "./agents/agentForm.ts";
import { handoverAgentProblem, handoverChoices, handoverDotProblem, handoverWorkOrders } from "./agents/handover.ts";
import { EMPTY_CHIEF_FORM, EMPTY_DOT_FORM, dotCreateBody, dotFormProblems, dotUpdateBody, formFromDot, formFromProposal } from "./dots/dotForm.ts";
import { sortDots } from "./dots/DotsPage.tsx";
import {
  fetchedPages,
  findingSources,
  formatCost,
  formatDuration,
  infoDurationMs,
  outboundCounts,
  outboundRows,
  redirectTargets,
  unsavedFetchText,
} from "./info/info.ts";
import {
  infoSettingsProblems,
  linesDraft,
  mcpServerProblems,
  mcpToolClaimsOf,
  mergeMcpTools,
  newMcpServer,
  newSearchSource,
  savedSame,
  searchSourceProblems,
  toggleMcpTool,
} from "./settings/infoSettings.ts";
import {
  GENERAL_KEYS,
  INFO_LIMIT_GROUPS,
  PATROL_GROUPS,
  PATROL_KEYS,
  getPath,
  patrolDefaultConflicts,
  pickPatch,
  setPath,
  settingsProblems,
} from "./settings/settingsForm.ts";
import { boardColumns, closedCutoff, deadlineState, filterWorkOrders, planProgress, stallText, workOrderQuery } from "./work-orders/workOrders.ts";

const NOW = new Date("2026-11-15T12:00:00.000Z");
const listItem = (over: Partial<DotListItem> = {}): DotListItem => ({ ...dot(), toolsetVersion: 2, compactionTrigger: null, contextWindow: 128_000, ...over });

describe("任务单看板", () => {
  it("按状态分栏；进行中的按截止时间，再按最近更新", () => {
    const list = [
      workOrder({ id: "a", status: "working", updatedAt: "2026-11-15T09:00:00.000Z" }),
      workOrder({ id: "b", status: "working", updatedAt: "2026-11-15T11:00:00.000Z" }),
      workOrder({ id: "c", status: "working", deadline: "2026-11-16T00:00:00.000Z" }),
      workOrder({ id: "d", status: "submitted" }),
      workOrder({ id: "e", status: "input_required" }),
      workOrder({ id: "f", status: "completed", closedAt: "2026-11-15T08:00:00.000Z" }),
      workOrder({ id: "g", status: "canceled", closedAt: "2026-11-15T10:00:00.000Z" }),
      workOrder({ id: "h", status: "failed", closedAt: "2026-10-01T00:00:00.000Z" }),
    ];
    const cols = boardColumns(list, "7d", NOW);
    expect(cols.map((c) => [c.column.key, c.items.map((w) => w.id)])).toEqual([
      ["submitted", ["d"]],
      ["working", ["c", "b", "a"]],
      ["input_required", ["e"]],
      ["done", ["g", "f"]], // 新结束的在前，超过 7 天的不显示
    ]);
    expect(boardColumns(list, "all", NOW)[3]!.items.map((w) => w.id)).toEqual(["g", "f", "h"]);
  });

  it("旧单没有 closedAt 时按最后更新时间算", () => {
    const old = workOrder({ status: "completed", closedAt: null, updatedAt: "2026-11-15T11:00:00.000Z" });
    expect(boardColumns([old], "1d", NOW)[3]!.items).toHaveLength(1);
    expect(closedCutoff("1d", NOW)).toBe("2026-11-14T12:00:00.000Z");
    expect(closedCutoff("all", NOW)).toBeNull();
  });

  it("计划进度、截止时间、停滞", () => {
    const step = (status: "done" | "skipped" | "pending") => ({ id: status, title: status, status, dependsOn: [], agentIds: [], notes: null });
    expect(planProgress([step("done"), step("skipped"), step("pending")])).toEqual({ done: 2, total: 3 });
    expect(deadlineState({ deadline: "2026-11-15T11:00:00.000Z", status: "working" }, NOW)).toBe("overdue");
    expect(deadlineState({ deadline: "2026-11-16T01:00:00.000Z", status: "working" }, NOW)).toBe("soon");
    expect(deadlineState({ deadline: "2026-11-20T00:00:00.000Z", status: "working" }, NOW)).toBe("ok");
    expect(deadlineState({ deadline: "2026-11-15T11:00:00.000Z", status: "completed" }, NOW)).toBeNull();
    expect(deadlineState({ deadline: null, status: "working" }, NOW)).toBeNull();
    const stalled = (count: number, level: number) => workOrder({ stall: { count, level, lastCheckedAt: null, lastErrorSignature: null } });
    expect(stallText(stalled(0, 0))).toBeNull();
    expect(stallText(stalled(3, 0))).toBe("连续 3 次巡检没有进展");
    expect(stallText(stalled(3, 1))).toContain("已提醒 Dot");
    expect(stallText(stalled(5, 2))).toContain("重新规划后仍然停滞");
  });

  it("服务端不认新筛选时本地再过一遍", () => {
    const list = [
      workOrder({ id: "u", origin: "user" }),
      workOrder({ id: "c1", origin: "dot", issuerDotId: "dot_c" }),
      workOrder({ id: "x", origin: "dot", issuerDotId: "dot_c", dotId: "dot_2" }),
    ];
    expect(filterWorkOrders(list, { origin: "user" }).map((w) => w.id)).toEqual(["u"]);
    expect(filterWorkOrders(list, { issuerDotId: "dot_c", dotId: "dot_1" }).map((w) => w.id)).toEqual(["c1"]);
    expect(workOrderQuery({ dotId: "dot_1", origin: "dot", closed: "30d" })).toEqual({ dotId: "dot_1", origin: "dot" });
  });
});

describe("信息搜集页", () => {
  it("发出去的内容按种类单列：搜索词、网址、MCP 参数", () => {
    const rows = outboundRows([
      logEntry({ seq: 1, tool: "web_search", params: { query: "OpenDots 发布" } }),
      logEntry({ seq: 2, tool: "fetch_url", params: { url: "https://example.com/a" } }),
      logEntry({ seq: 3, tool: "mcp__docs__search", params: { q: "x", limit: 3 } }),
      logEntry({ seq: 4, tool: "read_file", params: { path: "a.ts" }, outbound: false }),
      logEntry({ seq: 5, tool: "web_search", params: { q: "参数名不对" }, error: "失败" }),
    ]);
    expect(rows.map((r) => [r.seq, r.kind, r.value])).toEqual([
      [1, "query", "OpenDots 发布"],
      [2, "url", "https://example.com/a"],
      [3, "mcp", '{"q":"x","limit":3}'],
      [5, "other", '{"q":"参数名不对"}'],
    ]);
    expect(rows[3]!.error).toBe("失败");
    expect(outboundCounts(rows)).toEqual({ query: 1, url: 1, mcp: 1, other: 1 });
  });

  it("抓取的每一跳（fetch_hop）折叠在 fetch_url 下面：一次抓取只算一次，重定向到的网址列在这一行的连接记录里", () => {
    // 顺序照服务端：每一跳在抓取过程中记，fetch_url 自己那条在工具结束后记。
    const rows = outboundRows([
      logEntry({ seq: 1, tool: "fetch_hop", params: { url: "https://example.com/a", address: "93.184.216.34", via: "direct", status: null, error: "ECONNREFUSED", outbound: true }, error: "ECONNREFUSED" }),
      logEntry({ seq: 2, tool: "fetch_hop", params: { url: "https://example.com/a", address: "93.184.216.35", via: "direct", status: 302, error: null, outbound: true } }),
      logEntry({ seq: 3, tool: "fetch_hop", params: { url: "https://cdn.example.net/a?x=1", address: "1.2.3.4:443", via: "proxy", status: 302, error: null, outbound: true } }),
      logEntry({ seq: 4, tool: "fetch_hop", params: { url: "http://127.0.0.1/x", address: "", via: "direct", status: null, error: "本机地址", outbound: false }, outbound: false, error: "本机地址" }),
      logEntry({ seq: 5, tool: "fetch_url", params: { url: "https://EXAMPLE.com/a" }, error: "不能抓取：重定向到 http://127.0.0.1/x：本机地址" }),
    ]);
    expect(rows.map((r) => [r.seq, r.kind, r.tool, r.value])).toEqual([[5, "url", "fetch_url", "https://EXAMPLE.com/a"]]);
    expect(rows[0]!.hops.map((h) => h.seq)).toEqual([1, 2, 3, 4]);
    expect(rows[0]!.hops[2]).toMatchObject({ url: "https://cdn.example.net/a?x=1", address: "1.2.3.4:443", via: "proxy", status: 302 });
    expect(redirectTargets(rows[0]!)).toEqual(["https://cdn.example.net/a?x=1", "http://127.0.0.1/x"]);
    expect(outboundCounts(rows).url).toBe(1);
  });

  it("用时、花费、来源编号、抓到的网页", () => {
    expect(infoDurationMs(infoTask({ startedAt: "2026-11-15T11:58:00.000Z", completedAt: null }), NOW)).toBe(120_000);
    expect(infoDurationMs(infoTask({ startedAt: null }), NOW)).toBeNull();
    expect(formatDuration(45_000)).toBe("45 秒");
    expect(formatDuration(125_000)).toBe("2 分 5 秒");
    expect(formatDuration(3_900_000)).toBe("1 小时 5 分");
    expect(formatDuration(null)).toBe("—");
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(0.004)).toBe("$0.0040");
    expect(formatCost(1.234)).toBe("$1.23");
    const result = {
      summary: "s",
      findings: [],
      sources: [{ n: 1, kind: "url" as const, ref: "https://example.com", title: "例子" }],
      gaps: [],
      submitted: true,
      truncated: false,
    };
    expect(findingSources(result, [1, 7]).map((x) => [x.n, x.source?.title ?? null])).toEqual([
      [1, "例子"],
      [7, null],
    ]);
    expect(fetchedPages(undefined)).toEqual([]);
  });

  it("抓到的网页只列服务端实际存下的：抓取失败占了编号、计入 pagesFetched，但不列出来（展开会是 404）", () => {
    // 第 1 次抓取 404、第 2 次成功：pagesFetched 是 2，盘上只有 pages/2.md
    const t = infoTask({ status: "completed", usage: { ...infoTask().usage, pagesFetched: 2 } });
    const saved = [{ n: 2, url: "https://ok.example/", title: "能打开的" }];
    expect(fetchedPages(saved).map((p) => p.n)).toEqual([2]);
    expect(unsavedFetchText(t, 1)).toBe("另有 1 次抓取没有存下网页（抓取失败也计入抓取的网页数）");
    // 按编号排、同一编号只列一次、不认不是正整数的编号
    const messy = [
      { n: 7, url: "", title: "" },
      { n: 3, url: "u3", title: "t3" },
      { n: 3, url: "dup", title: "dup" },
      { n: 0, url: "", title: "" },
      { n: 1.5, url: "", title: "" },
    ];
    expect(fetchedPages(messy)).toEqual([
      { n: 3, url: "u3", title: "t3" },
      { n: 7, url: "", title: "" },
    ]);
    // 都存下了、还没结束（这一页可能正在抓）：不说
    expect(unsavedFetchText(t, 2)).toBeNull();
    expect(unsavedFetchText({ ...t, status: "running" }, 0)).toBeNull();
  });
});

describe("新建 Agent", () => {
  it("只能选这个项目的、ready 的、不是合并用的工作区", () => {
    const list = [
      workspace({ id: "ws_1", projectId: "prj_1", status: "ready", kind: "worktree" }),
      workspace({ id: "ws_2", projectId: "prj_1", status: "initializing", kind: "worktree" }),
      workspace({ id: "ws_3", projectId: "prj_1", status: "ready", kind: "merge_temp" }),
      workspace({ id: "ws_4", projectId: "prj_2", status: "ready", kind: "worktree" }),
    ];
    expect(selectableWorkspaces(list, "prj_1").map((w) => w.id)).toEqual(["ws_1"]);
    const f = { ...EMPTY_AGENT_FORM, projectId: "prj_1", workspaceId: "ws_2", title: "t", brief: "b" };
    expect(agentFormProblems(f, list)).toEqual(["选中的工作区现在不能用（还没 ready）"]);
    expect(agentFormProblems({ ...f, workspaceId: "ws_1" }, list)).toEqual([]);
    expect(agentFormProblems(EMPTY_AGENT_FORM, list)).toEqual(["请选一个项目", "请选一个工作区，或者新开 worktree", "请填写标题", "请写任务简报"]);
  });

  it("拼请求体：空的变 null，改动范围去空行去重", () => {
    expect(parseLines(" src/**\n\nsrc/**\ndocs/a.md ")).toEqual(["src/**", "docs/a.md"]);
    expect(workspaceCreateBody({ projectId: "prj_1", baseRef: " ", shortName: " fix " })).toEqual({ projectId: "prj_1", baseRef: null, shortName: "fix" });
    const f = { ...EMPTY_AGENT_FORM, title: " 修登录 ", brief: "看看", model: "", reasoningEffort: "high", changeScope: "" };
    expect(agentCreateBody(f, "ws_1")).toEqual({
      target: { kind: "workspace", workspaceId: "ws_1" },
      title: "修登录",
      brief: "看看",
      preset: "workspace_write",
      network: false,
      model: null,
      reasoningEffort: "high",
      changeScope: null,
      allowSharedWrite: false,
    });
    expect(agentCreateBody({ ...f, changeScope: "a\nb" }, "ws_1").changeScope).toEqual(["a", "b"]);
  });

  it("命令结果里取编号", () => {
    expect(resultId({ workspaceId: "ws_9", status: "creating" }, "workspaceId")).toBe("ws_9");
    expect(resultId({ id: "ag_9" }, "agentId")).toBe("ag_9");
    expect(resultId(null, "agentId")).toBeNull();
    expect(resultId({ agentId: 3 }, "agentId")).toBeNull();
  });
});

describe("交给 Dot 接管", () => {
  const mine = agent({ dotId: null, preset: "workspace_write" });

  it("只有你直接建的、没归档的能交出去", () => {
    expect(handoverAgentProblem(mine)).toBeNull();
    expect(handoverAgentProblem(agent({ dotId: "dot_1" }))).toMatch(/已经归/);
    expect(handoverAgentProblem(agent({ dotId: null, status: "archived" }))).toMatch(/归档/);
  });

  it("总 Dot、没绑项目、权限上限不够、旧会话的 Dot 不能选", () => {
    expect(handoverDotProblem(mine, listItem(), "prj_1")).toBeNull();
    expect(handoverDotProblem(mine, listItem({ role: "chief" }), "prj_1")).toMatch(/总 Dot/);
    expect(handoverDotProblem(mine, listItem(), "prj_2")).toMatch(/没绑定/);
    expect(handoverDotProblem(mine, listItem(), null)).toBeNull(); // 查不到项目时交给服务端
    expect(handoverDotProblem(agent({ dotId: null, preset: "full_access" }), listItem(), "prj_1")).toMatch(/超过了它的上限/);
    expect(handoverDotProblem(mine, listItem({ toolsetVersion: 1 }), "prj_1")).toMatch(/旧会话/);
    expect(handoverDotProblem(mine, listItem({ toolsetVersion: null }), "prj_1")).toBeNull();
  });

  it("接管到第 2 版的 Dot 不被挡（C9：只有 M1 的旧会话才挡，m3-spec 5.1）", () => {
    expect(handoverDotProblem(mine, listItem({ toolsetVersion: 2 }), "prj_1")).toBeNull();
    expect(handoverDotProblem(mine, listItem({ toolsetVersion: 3 }), "prj_1")).toBeNull();
  });

  it("能选的排前面；能挂的任务单是这个 Dot 在办的", () => {
    const choices = handoverChoices(mine, [listItem({ id: "a", name: "甲", role: "chief" }), listItem({ id: "b", name: "乙" })], "prj_1");
    expect(choices.map((c) => [c.dot.id, c.problem === null])).toEqual([
      ["b", true],
      ["a", false],
    ]);
    const list = [
      workOrder({ id: "w1", status: "working" }),
      workOrder({ id: "w2", status: "input_required" }),
      workOrder({ id: "w3", status: "submitted" }),
      workOrder({ id: "w4", status: "working", dotId: "dot_2" }),
    ];
    expect(handoverWorkOrders("dot_1", list).map((w) => w.id)).toEqual(["w1", "w2"]);
  });
});

describe("Dot 表单：总 Dot、照建议建、巡检间隔", () => {
  it("总 Dot 不绑项目、不设巡检间隔，带上 role", () => {
    const body = dotCreateBody({ ...EMPTY_CHIEF_FORM, modelId: "claude-x", projectIds: ["prj_1"], patrolIntervalMin: 10 });
    expect(body.role).toBe("chief");
    expect(body.projectIds).toEqual([]);
    expect("patrolIntervalMin" in body).toBe(false);
    expect(body.name).toBe("总 Dot");
    // 总 Dot 的权限上限恒为 read_only，带别的值服务端会拒绝（m2-spec 2.2、2.4）。
    expect(EMPTY_CHIEF_FORM.permissionCeiling).toBe("read_only");
    expect(body.permissionCeiling).toBe("read_only");
    expect(dotCreateBody({ ...EMPTY_DOT_FORM, name: "c", modelId: "m", role: "chief", permissionCeiling: "full_access" }).permissionCeiling).toBe("read_only");
  });

  it("专业 Dot 默认值不带新字段；设了巡检间隔、照建议建的才带", () => {
    const plain = dotCreateBody({ ...EMPTY_DOT_FORM, name: "a", modelId: "m" });
    expect(["role", "patrolIntervalMin", "proposalRequestId"].filter((k) => k in plain)).toEqual([]);
    const f = formFromProposal({ name: "后端 Dot", charter: "管接口", projectIds: ["prj_2"], reason: "r" }, "req_7");
    expect(f).toMatchObject({ name: "后端 Dot", charter: "管接口", projectIds: ["prj_2"], role: "specialist", proposalRequestId: "req_7" });
    const body = dotCreateBody({ ...f, modelId: "m", patrolIntervalMin: 20 });
    expect(body).toMatchObject({ proposalRequestId: "req_7", patrolIntervalMin: 20, projectIds: ["prj_2"] });
  });

  it("照建议预填时保留你已经选的模型", () => {
    const base = { ...EMPTY_DOT_FORM, provider: "openai", modelId: "gpt-x" };
    expect(formFromProposal({ name: "n", charter: "", projectIds: [], reason: "" }, "req_1", base)).toMatchObject({ provider: "openai", modelId: "gpt-x" });
  });

  it("巡检间隔和模型的缓存有效期不合时不能提交；总 Dot 不查", () => {
    const f = { ...EMPTY_DOT_FORM, name: "a", modelId: "m", provider: "openai" };
    expect(dotFormProblems(f)).toEqual([]);
    expect(dotFormProblems({ ...f, patrolIntervalMin: 40 })).toHaveLength(1);
    expect(dotFormProblems({ ...f, patrolIntervalMin: 2 })[0]).toMatch(/不能小于/);
    expect(dotFormProblems(f, 40)[0]).toMatch(/默认间隔/);
    expect(dotFormProblems({ ...f, role: "chief", patrolIntervalMin: 2 })).toEqual([]);
  });

  it("修改总 Dot 不带项目和权限上限；专业 Dot 改巡检间隔只带它", () => {
    const chief = dot({ role: "chief", projectIds: [] });
    expect(dotUpdateBody(chief, { ...formFromDot(chief), projectIds: ["prj_1"], permissionCeiling: "full_access", patrolIntervalMin: 10 })).toBeNull();
    const d = dot();
    expect(dotUpdateBody(d, { ...formFromDot(d), patrolIntervalMin: 20 })).toEqual({ patrolIntervalMin: 20 });
    expect(formFromDot({ ...d, role: undefined, patrolIntervalMin: undefined } as never)).toMatchObject({ role: "specialist", patrolIntervalMin: null });
  });

  it("Dot 列表里总 Dot 排第一，其余照服务端的顺序（里程碑 1 的顺序不变）", () => {
    const list = [listItem({ id: "b", name: "乙" }), listItem({ id: "a", name: "甲" }), listItem({ id: "c", name: "丙", role: "chief" })];
    expect(sortDots(list).map((d) => d.id)).toEqual(["c", "b", "a"]);
    const noChief = [listItem({ id: "z", name: "Z" }), listItem({ id: "y", name: "A" })];
    expect(sortDots(noChief).map((d) => d.id)).toEqual(["z", "y"]);
    expect(list.map((d) => d.id)).toEqual(["b", "a", "c"]);
  });
});

describe("设置：分区保存、巡检、信息搜集的上限", () => {
  it("各分区的字段路径在默认设置里都有，默认值没有问题", () => {
    for (const g of [...PATROL_GROUPS, ...INFO_LIMIT_GROUPS]) {
      for (const f of g.fields) expect(getPath(DEFAULT_SETTINGS, f.path), f.path).not.toBeUndefined();
    }
    expect(settingsProblems(DEFAULT_SETTINGS, PATROL_GROUPS)).toEqual([]);
    expect(settingsProblems(DEFAULT_SETTINGS, INFO_LIMIT_GROUPS)).toEqual([]);
    expect(infoSettingsProblems(DEFAULT_SETTINGS.info)).toEqual([]);
  });

  it("巡检间隔低于下限是错误；信息搜集的花费上限可以为空", () => {
    const s = setPath(DEFAULT_SETTINGS, "patrol.intervalMin", 2);
    expect(settingsProblems(s, PATROL_GROUPS)).toHaveLength(1);
    expect(settingsProblems(setPath(DEFAULT_SETTINGS, "info.maxCostUsd", null), INFO_LIMIT_GROUPS)).toEqual([]);
  });

  it("回复链层数和待处理建议数在「Dot 之间的限频和总闸」里可调（D-181），取值范围和 contracts 的一致", () => {
    const group = PATROL_GROUPS.find((g) => g.title === "Dot 之间的限频和总闸")!;
    const field = (path: string) => group.fields.find((f) => f.path === path);
    const depth = field("dots.mailMaxDepth");
    const proposals = field("dots.pendingProposalsMax");
    expect(depth).toMatchObject({ kind: "int", min: MAIL_MAX_DEPTH_RANGE.min, max: MAIL_MAX_DEPTH_RANGE.max });
    expect(proposals).toMatchObject({ kind: "int", min: PENDING_PROPOSALS_MAX_RANGE.min, max: PENDING_PROPOSALS_MAX_RANGE.max });
    expect(getPath(DEFAULT_SETTINGS, "dots.mailMaxDepth")).toBe(8);
    expect(getPath(DEFAULT_SETTINGS, "dots.pendingProposalsMax")).toBe(3);
    // 网页拦下的和服务端的设置结构拒绝的一致：边界上的能存，越界的、小数都拦下
    for (const [path, range] of [
      ["dots.mailMaxDepth", MAIL_MAX_DEPTH_RANGE],
      ["dots.pendingProposalsMax", PENDING_PROPOSALS_MAX_RANGE],
    ] as const) {
      for (const v of [range.min, range.max]) {
        const s = setPath(DEFAULT_SETTINGS, path, v);
        expect(settingsProblems(s, PATROL_GROUPS), `${path}=${v}`).toEqual([]);
        expect(SettingsSchema.safeParse(s).success, `${path}=${v}`).toBe(true);
      }
      for (const v of [range.min - 1, range.max + 1, range.min + 0.5]) {
        const s = setPath(DEFAULT_SETTINGS, path, v);
        expect(settingsProblems(s, PATROL_GROUPS), `${path}=${v}`).toHaveLength(1);
        expect(SettingsSchema.safeParse(s).success, `${path}=${v}`).toBe(false);
      }
    }
  });

  it("每个分区只保存自己管的顶层段，不会把别的分区的改动带上", () => {
    let edited: Settings = setPath(DEFAULT_SETTINGS, "patrol.intervalMin", 20);
    edited = setPath(edited, "maxConcurrentAgents", DEFAULT_SETTINGS.maxConcurrentAgents + 1);
    expect(Object.keys(pickPatch(DEFAULT_SETTINGS, edited, PATROL_KEYS))).toEqual(["patrol"]);
    expect(Object.keys(pickPatch(DEFAULT_SETTINGS, edited, GENERAL_KEYS))).toEqual(["maxConcurrentAgents"]);
    expect(pickPatch(DEFAULT_SETTINGS, DEFAULT_SETTINGS, ["info"])).toEqual({});
    const overlap = PATROL_KEYS.filter((k) => GENERAL_KEYS.includes(k) || k === "info");
    expect(overlap).toEqual([]);
  });

  it("改默认巡检间隔时，列出和它不合的、没设自己间隔的专业 Dot", () => {
    const dots = [
      { name: "甲", role: "specialist", patrolIntervalMin: null, model: { provider: "openai" } },
      { name: "乙", role: "specialist", patrolIntervalMin: 10, model: { provider: "openai" } },
      { name: "总", role: "chief", patrolIntervalMin: null, model: { provider: "openai" } },
      { name: "丁", role: "specialist", patrolIntervalMin: null, model: { provider: "deepseek" } },
    ];
    expect(patrolDefaultConflicts(40, dots, patrolIntervalProblem)).toEqual([`甲：${patrolIntervalProblem(40, { provider: "openai" })}`]);
    expect(patrolDefaultConflicts(15, dots, patrolIntervalProblem)).toEqual([]);
  });
});

describe("信息搜集的设置", () => {
  it("新加的来源：model_native 默认不启用，SearXNG 带本机地址", () => {
    expect(newSearchSource("model_native")).toMatchObject({ kind: "model_native", enabled: false });
    expect(newSearchSource("searxng")).toMatchObject({ baseUrl: "http://127.0.0.1:8888", enabled: true });
    expect(newSearchSource("brave").id).toMatch(/^src_/);
    // DeepSeek 搜索：默认用官方地址（baseUrl 留空），启用，密钥名要你填
    expect(newSearchSource("deepseek")).toMatchObject({ kind: "deepseek", label: "DeepSeek", baseUrl: null, apiKeySecret: null, enabled: true });
    expect(newMcpServer().id).toMatch(/^mcp_/);
  });

  it("来源和 MCP 服务的校验：地址只认 http/https，要密钥的要填密钥名", () => {
    const brave = { ...newSearchSource("brave"), label: "Brave" };
    expect(searchSourceProblems(brave)).toEqual(["Brave：要填密钥名"]);
    expect(searchSourceProblems({ ...brave, enabled: false })).toEqual([]);
    expect(searchSourceProblems({ ...brave, apiKeySecret: "brave key" })[0]).toMatch(/空格和斜杠/);
    // DeepSeek 和 Brave、Tavily 一样要密钥；地址可以改成别的兼容地址，照样只认 http/https
    const ds = { ...newSearchSource("deepseek"), label: "DS" };
    expect(searchSourceProblems(ds)).toEqual(["DS：要填密钥名"]);
    expect(searchSourceProblems({ ...ds, apiKeySecret: "deepseek_api_key" })).toEqual([]);
    expect(searchSourceProblems({ ...ds, apiKeySecret: "deepseek_api_key", baseUrl: "https://proxy.example.com/deepseek" })).toEqual([]);
    expect(searchSourceProblems({ ...ds, apiKeySecret: "deepseek_api_key", baseUrl: "ftp://x" })[0]).toMatch(/http/);
    expect(searchSourceProblems({ ...newSearchSource("searxng"), baseUrl: "javascript:alert(1)" })[0]).toMatch(/http/);
    expect(searchSourceProblems({ ...newSearchSource("searxng"), baseUrl: null })[0]).toMatch(/要填地址/);
    const m = { ...newMcpServer(), label: "文档", url: "file:///x" };
    expect(mcpServerProblems(m)).toEqual(["文档：地址要以 http:// 或 https:// 开头"]);
    expect(mcpServerProblems({ ...m, url: "https://mcp.example.com/mcp" })).toEqual([]);
    const dup = { ...DEFAULT_SETTINGS.info, searchSources: [{ ...brave, enabled: false }, { ...brave, enabled: false }] };
    expect(infoSettingsProblems(dup)).toContain(`搜索来源编号重复：${brave.id}`);
    expect(infoSettingsProblems({ ...DEFAULT_SETTINGS.info, allowedDirs: ["/a", " "] })).toContain("允许读的目录里有空行");
  });

  it("允许读的目录：打回车、行尾空格不被吞掉；外面的值变了才换掉输入框里的字", () => {
    // 刚打了回车，还没开始打第二行。
    expect(linesDraft("/srv/a\n", ["/srv/a"])).toBe("/srv/a\n");
    // 路径里有空格，空格是正在打的最后一个字。
    expect(linesDraft("/srv/my ", ["/srv/my"])).toBe("/srv/my ");
    expect(linesDraft("/srv/a\n\n/srv/b", ["/srv/a", "/srv/b"])).toBe("/srv/a\n\n/srv/b");
    // 放弃改动、服务端的设置变了：换成现在的值。
    expect(linesDraft("/srv/a\n/srv/b", ["/srv/a"])).toBe("/srv/a");
    expect(linesDraft("", ["/x", "/y"])).toBe("/x\n/y");
  });

  it("试搜、列出工具只给已保存且没改过的", () => {
    const s = { ...newSearchSource("searxng"), id: "src_1" };
    expect(savedSame([s], { ...s })).toBe(true);
    expect(savedSame([s], { ...s, label: "改了" })).toBe(false);
    expect(savedSame([], s)).toBe(false);
  });

  const tool = (name: string, hash: string, description = `${name} 的说明`): McpAllowedTool => ({ name, description, inputSchema: { type: "object" }, hash });

  it("列出工具之后和已勾选的比对：没变、变了、新的、这次没列出来", () => {
    const allowed = [tool("search", "h1"), tool("fetch", "h2"), tool("gone", "h3")];
    const listed = [tool("search", "h1"), tool("fetch", "h2b", "改过的说明"), tool("write", "h4")];
    expect(mergeMcpTools(allowed, listed).map((r) => [r.name, r.state])).toEqual([
      ["search", "allowed"],
      ["fetch", "changed"],
      ["write", "new"],
      ["gone", "missing"],
    ]);
    // 还没列出工具时，勾选过的按已勾选显示。
    expect(mergeMcpTools(allowed, null).map((r) => r.state)).toEqual(["allowed", "allowed", "allowed"]);
  });

  it("勾选存下现在列出来的那一份；说明变了的重新勾选后换成新的哈希", () => {
    const allowed = [tool("fetch", "h2")];
    const [row] = mergeMcpTools(allowed, [tool("fetch", "h2b", "改过的说明")]);
    expect(row!.state).toBe("changed");
    const reconfirmed = toggleMcpTool(allowed, row!, true);
    expect(reconfirmed).toEqual([{ name: "fetch", description: "改过的说明", inputSchema: { type: "object" }, hash: "h2b" }]);
    expect(toggleMcpTool(reconfirmed, row!, false)).toEqual([]);
    const [fresh] = mergeMcpTools([], [tool("write", "h4")]);
    expect(toggleMcpTool([], fresh!, true).map((t) => t.hash)).toEqual(["h4"]);
  });

  it("工具自报的标题和提示（title、annotations）列成'对方自称'，类型不对的不显示", () => {
    // 形状照 McpToolsResponse.tools 的可选字段（server/src/info/mcp/index.ts 的 McpListedTool）。
    expect(
      mcpToolClaimsOf({
        name: "search",
        title: "搜索文档",
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      }),
    ).toEqual({
      title: "搜索文档",
      hints: [
        { text: "只读", caution: false },
        { text: "不会删改已有的东西", caution: false },
        { text: "重复调用结果一样", caution: false },
        { text: "会访问它自己以外的地方", caution: false },
      ],
    });
    // 会改东西的说法标出来
    expect(mcpToolClaimsOf({ name: "rm", annotations: { readOnlyHint: false, destructiveHint: true } })).toEqual({
      title: null,
      hints: [
        { text: "不是只读", caution: true },
        { text: "可能删改已有的东西", caution: true },
      ],
    });
    // 类型不对的不显示；不按 MCP 规范的默认值补
    expect(mcpToolClaimsOf({ title: " 标题 ", annotations: { readOnlyHint: "yes", openWorldHint: false } })).toEqual({
      title: "标题",
      hints: [{ text: "只在它自己的范围里", caution: false }],
    });
    expect(mcpToolClaimsOf({ name: "x", title: "  ", annotations: null })).toBeNull();
    expect(mcpToolClaimsOf({ name: "x", description: "d" })).toBeNull();
    expect(mcpToolClaimsOf({ name: "x", annotations: {} })).toBeNull();
    expect(mcpToolClaimsOf(null)).toBeNull();
    // 不在这个形状里的位置不认（顶层的 readOnlyHint）
    expect(mcpToolClaimsOf({ name: "x", readOnlyHint: true })).toBeNull();
    // 对方给的标题太长时截短
    expect(mcpToolClaimsOf({ title: "长".repeat(300) })!.title).toBe(`${"长".repeat(200)}…`);
  });
});
