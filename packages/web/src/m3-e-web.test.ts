// SPDX-License-Identifier: GPL-3.0-or-later
// 块 E：里程碑 3 的网页（m3-spec 9.2、3.6、5.3、7.8、7.9、7.12、8.3）——记忆页、档案的确认、撤销的确认框、
// 409 的提示、Dot 对话页的用量、徽标、横幅和按钮、会话分隔线、设置页、缓存更新。
// 纯函数直接测；页面用服务端渲染跑一遍（node 环境，数据事先放进查询缓存，假的客户端不会被调用）。
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type {
  DotCompaction,
  DotCompactionListItem,
  DotListItem,
  DotMessage,
  Memory,
  MemoryListItem,
  MemoryRepo,
  MemoryWrite,
  UserProfile,
} from "@opendots/contracts";
import { ApiRequestError } from "./api/client.ts";
import { applyCacheOps, planCacheOps } from "./api/cacheUpdates.ts";
import { qk } from "./api/keys.ts";
import { ServicesContext } from "./api/services.ts";
import type { Services } from "./api/services.ts";
import { NotificationCard } from "./components/NotificationCard.tsx";
import { hrefFor, links, parseHash } from "./lib/router.ts";
import { memoryToolSummary } from "./lib/memoryTool.ts";
import { ChiefSidePanel } from "./pages/dots/ChiefSidePanel.tsx";
import { DotConversation, earlierUserItems } from "./pages/dots/DotConversation.tsx";
import { DotBanners, DotHeader } from "./pages/dots/DotHeader.tsx";
import {
  NEW_SESSION_CONFIRM,
  activeCompaction,
  autoFailLimitText,
  compactingBadgeText,
  compactionDividerText,
  contextFullText,
  lastFailedCompaction,
  newestFirst,
  savedMemoryCount,
  splitSeed,
  usageText,
} from "./pages/dots/compaction.ts";
import { SaveError, WriteHistory, reloadAfterRevertConflict } from "./pages/memory/MemoryBits.tsx";
import { MemoryPage, effectiveMemorySort, memoryListFilter } from "./pages/memory/MemoryPage.tsx";
import { COMPACT_NOW_CONFIRM, compactRetryAllowed, confirmCompact } from "./lib/compactConfirm.ts";
import { ProfileView } from "./pages/memory/ProfileView.tsx";
import {
  canConfirmProfile,
  conflictRev,
  diffLines,
  isConflict,
  laterWriteCount,
  memoryFormProblem,
  memoryPatch,
  emptyMemoryForm,
  profileChiefBanner,
  profileCountText,
  repoLagText,
  revertConfirmText,
  secretsHiddenText,
  writeContentText,
} from "./pages/memory/memory.ts";
import { MemorySettings } from "./pages/settings/MemorySettings.tsx";
import { DotsSettings, invalidateAfterPurgeError } from "./pages/settings/DotsSettings.tsx";
import { buildTranscript } from "./lib/piMessage.ts";
import { DOT_MODEL, dot, dotMessage, notification, stored } from "./test/fixtures.ts";
import { dotSession } from "./test/m2-f-fixtures.ts";

const AT = "2026-11-15T10:00:00.000Z";
const empty = { items: [], nextCursor: null };
const NONCE = "abcd1234";

function memory(over: Partial<Memory> = {}): Memory {
  return {
    id: "mem_1",
    dotId: "dot_1",
    type: "procedure",
    title: "部署流程",
    description: "先构建再部署",
    body: "pnpm build\n然后 deploy",
    origin: "user",
    originRef: null,
    rev: 3,
    status: "live",
    createdAt: AT,
    updatedAt: AT,
    createdBy: "dot",
    updatedBy: "dot",
    lastWriteId: "mwr_3",
    ...over,
  };
}

function listItem(over: Partial<MemoryListItem> = {}): MemoryListItem {
  const { body: _b, ...m } = memory();
  return { ...m, useCount: 5, lastUsedAt: AT, ...over };
}

function write(over: Partial<MemoryWrite> = {}): MemoryWrite {
  return {
    id: "mwr_1",
    scope: "dot_1",
    rev: 1,
    memoryId: "mem_1",
    op: "update",
    by: "dot",
    byDotId: "dot_1",
    reason: "补上部署的步骤",
    revertOf: null,
    prevWriteId: null,
    after: { type: "procedure", title: "部署流程", description: "先构建再部署", body: "pnpm build", origin: "user", originRef: null },
    commandId: "cmd:dot:dss_0:12:0",
    at: AT,
    ...over,
  };
}

function profile(over: Partial<UserProfile> = {}): UserProfile {
  return { id: "profile", rev: 3, body: "称呼：小明", updatedAt: AT, updatedBy: "dot", updatedByDotId: "dot_c", lastWriteId: "mwr_p3", ...over };
}

function compaction(over: Partial<DotCompaction> = {}): DotCompaction {
  return {
    id: "dcp_1",
    dotId: "dot_1",
    sessionId: "dss_0",
    newSessionId: "dss_1",
    trigger: "threshold",
    resume: false,
    status: "completed",
    memoryFlush: "done",
    flushFromOrdinal: 10,
    method: "in_prefix",
    tokensBefore: 120_000,
    tokensAfter: 30_000,
    cutOrdinal: 20,
    summary: "## 摘要\n做到一半",
    coveredFrom: null,
    costUsd: 0.12,
    turnIds: [],
    error: null,
    startedAt: AT,
    endedAt: AT,
    by: "opendots",
    ...over,
  };
}

const listOf = <T,>(items: T[]) => ({ items, nextCursor: null });
const paged = <T,>(items: T[]) => ({ pages: [{ items, nextCursor: null }], pageParams: [null] });
const dotItem = (over: Partial<DotListItem> = {}): DotListItem => ({ ...dot(), toolsetVersion: 3, compactionTrigger: 120_000, contextWindow: 150_000, ...over });

function setup(fill: (qc: QueryClient) => void = () => {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  qc.setQueryData(qk.dots(), empty);
  qc.setQueryData(qk.requests({ status: "pending" }), empty);
  qc.setQueryData(qk.notifications({ status: "unread" }), empty);
  qc.setQueryData(qk.memoryRepos(), empty);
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

/** 带某段文字的按钮的开始标签（看 disabled）。 */
function buttonTag(html: string, text: string): string {
  const at = html.indexOf(`${text}</button>`);
  expect(at, text).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<button", at), at);
}

describe("路由（m3-spec 9.2）", () => {
  it("#/memory、#/memory/<dot>/<记忆>?tab=history、#/memory/<dot>/new、#/memory/profile 来回一致", () => {
    for (const href of ["#/memory", "#/memory/profile", "#/memory/profile?tab=history", "#/memory/dot_1", "#/memory/dot_1?tab=history", "#/memory/dot_1/mem_1", "#/memory/dot_1/mem_1?tab=history", "#/memory/dot_1/new"]) {
      expect(hrefFor(parseHash(href)), href).toBe(href);
    }
    expect(parseHash("#/memory/dot_1/mem_1?tab=history")).toEqual({
      page: "memory",
      target: { kind: "dot", dotId: "dot_1", memoryId: "mem_1", creating: false, history: true },
    });
    expect(links.profile(true)).toBe("#/memory/profile?tab=history");
    expect(links.settings("memory")).toBe("#/settings/memory");
  });
});

describe("记忆页的纯函数（m3-spec 3.6、5.3）", () => {
  it("撤销的确认框按操作写清后果；之后还改过的提示一起覆盖", () => {
    const text = revertConfirmText(write({ op: "update" }), "部署流程", 2);
    expect(text).toContain("撤销这次修改：「部署流程」会恢复成这次修改之前的内容。");
    expect(text).toContain("之后还改过 2 次，撤销会把它们一起覆盖");
    expect(revertConfirmText(write({ op: "create" }), "x", 0)).toContain("会被删除");
    expect(revertConfirmText(write({ op: "create" }), "x", 0)).not.toContain("之后还改过");
    expect(revertConfirmText(write({ op: "delete" }), "x", 0)).toContain("恢复成删除前的内容");
    expect(revertConfirmText(write({ op: "restore" }), "x", 0)).toContain("再次删除");
    expect(revertConfirmText(write({ op: "profile", memoryId: null }), null, 1)).toContain("用户档案会恢复成这次改动之前的内容");
  });

  it("之后又写过几次：同一条记忆（或档案）、rev 更大的", () => {
    const loaded = [write({ id: "a", rev: 5 }), write({ id: "b", rev: 4, memoryId: "mem_2" }), write({ id: "c", rev: 3 }), write({ id: "d", rev: 2 })];
    expect(laterWriteCount(write({ rev: 2 }), loaded)).toBe(2);
    expect(laterWriteCount(write({ rev: 5 }), loaded)).toBe(0);
  });

  it("前后对比按行", () => {
    expect(diffLines("a\nb\nc", "a\nB\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "B" },
      { kind: "same", text: "c" },
    ]);
    expect(diffLines("", "x")).toEqual([{ kind: "add", text: "x" }]);
    expect(writeContentText(null)).toBe("");
    expect(writeContentText({ body: "档案" })).toBe("档案");
    expect(writeContentText(write().after)).toContain("标题：部署流程");
  });

  it("409：认得出、读得到现在的版本", () => {
    const err = new ApiRequestError(409, "conflict", "这条记忆已经被改过（现在是第 4 版），请重新加载", { currentRev: 4 });
    expect(isConflict(err)).toBe(true);
    expect(conflictRev(err)).toBe(4);
    expect(isConflict(new ApiRequestError(400, "bad_request", "x"))).toBe(false);
    expect(isConflict(new Error("x"))).toBe(false);
  });

  it("档案：总 Dot 改过的提示、确认按钮只在 updatedBy=dot 且没改时能点、字数", () => {
    expect(profileChiefBanner(profile(), "记下称呼")).toMatch(/^总 Dot 在 .+ 改过，理由：记下称呼$/);
    expect(profileChiefBanner(profile({ updatedBy: "user" }), "x")).toBeNull();
    expect(profileChiefBanner(profile({ rev: 0 }), null)).toBeNull();
    expect(canConfirmProfile(profile(), false)).toBe(true);
    expect(canConfirmProfile(profile(), true)).toBe(false);
    expect(canConfirmProfile(profile({ updatedBy: "user" }), false)).toBe(false);
    expect(profileCountText("一二三", 2)).toEqual({ text: "3 / 2 字", over: true });
  });

  it("表单校验、只带改了的字段、疑似密钥和仓库落后的提示", () => {
    const f = { ...emptyMemoryForm(), title: "t", description: "d", body: "b" };
    expect(memoryFormProblem(f, 8000)).toBeNull();
    expect(memoryFormProblem({ ...f, title: "a\nb" }, 8000)).toBe("标题只能写一行");
    expect(memoryFormProblem({ ...f, title: "字".repeat(81) }, 8000)).toBe("标题最多 80 字");
    expect(memoryFormProblem({ ...f, body: "长".repeat(11) }, 10)).toContain("正文最多 10 字");
    // 修改时正文没改：调低上限后只改标题照样能保存（服务端只核对改了的正文，审查 api-3）；正文改了才按上限
    const long = { body: "长".repeat(9000) };
    expect(memoryFormProblem({ ...f, ...long, title: "新标题" }, 8000, long)).toBeNull();
    expect(memoryFormProblem({ ...f, body: `${long.body}。` }, 8000, long)).toContain("正文最多 8000 字");
    expect(memoryFormProblem({ ...f, ...long }, 8000, null)).toContain("正文最多 8000 字");
    expect(memoryPatch(memory(), { type: "procedure", title: " 新标题 ", description: "先构建再部署", body: memory().body, origin: "user", reason: "" })).toEqual({ title: "新标题" });
    expect(secretsHiddenText({ secretsHidden: 2 })).toContain("有 2 处疑似密钥");
    expect(secretsHiddenText({ secretsHidden: 0 })).toBeNull();
    expect(repoLagText({ headRev: 5, committedRev: 4, lastError: "磁盘满" })).toMatch(/^git 历史落后了：磁盘满/);
    expect(repoLagText({ headRev: 5, committedRev: 3, lastError: null })).toBe("git 历史落后了：还有 2 次写入在排队提交");
    expect(repoLagText({ headRev: 5, committedRev: 5, lastError: null })).toBeNull();
    expect(memoryListFilter(" 部署 ", "procedure", "used", true)).toEqual({ q: "部署", type: "procedure", sort: "used", status: "live,deleted" });
    expect(memoryListFilter("", "", "updated", false)).toEqual({});
  });
});

describe("Dot 对话页的纯函数（m3-spec 7.8、7.9、7.12、9.2）", () => {
  it("用量、徽标、确认框", () => {
    expect(usageText(90_000, 120_000)).toBe("上下文 90k / 触发点 120k");
    expect(usageText(90_000, null)).toBe("上下文 90k");
    expect(usageText(null, 120_000)).toBeNull();
    expect(compactingBadgeText({ status: "saving_memory" })).toBe("正在压缩：存记忆");
    expect(compactingBadgeText({ status: "summarizing" })).toBe("正在压缩：生成摘要");
    expect(compactingBadgeText({ status: "swapping" })).toBe("正在压缩：换会话");
    expect(compactingBadgeText(null)).toBe("正在压缩");
    expect(activeCompaction([compaction({ id: "a", status: "summarizing" }), compaction({ id: "b" })])?.id).toBe("a");
    expect(activeCompaction([compaction()])).toBeNull();
    expect(NEW_SESSION_CONFIRM).toBe("新会话里没有现在这段对话的摘要，只有记忆、用户档案和状态板。只是上下文太长的话，用“现在压缩”。");
  });

  it("自动压缩失败到上限的横幅、context_full 的文字", () => {
    const s = dotSession({ id: "dss_1", compactFailures: 3 });
    const failed = [compaction({ id: "x", sessionId: "dss_1", status: "failed", error: "摘要请求超时" })];
    expect(autoFailLimitText(s, 3, failed)).toBe("自动压缩已经失败 3 次，不再自动重试：摘要请求超时");
    expect(autoFailLimitText(dotSession({ compactFailures: 2 }), 3, failed)).toBeNull();
    const body = "前端 Dot 紧急压缩后仍然放不下这一批（约 210000 token，窗口 200000）。可以点“重试压缩”，或者“新开会话”从头开始。";
    expect(contextFullText("前端 Dot", { body }, null)).toBe(body);
    expect(contextFullText("前端 Dot", null, { error: "窗口 8000 token，放不下摘要请求", tokensBefore: 9000 })).toContain("窗口 8000 token，放不下摘要请求");
  });

  it("分隔线：存了几条记忆按存记忆那一轮的工具命令数", () => {
    const writes = [
      write({ commandId: "cmd:dot:dss_0:10:0" }),
      write({ commandId: "cmd:dot:dss_0:11:1" }),
      write({ commandId: "cmd:dot:dss_0:5:0" }), // 存记忆那一轮之前的
      write({ commandId: "cmd:dot:dss_9:12:0" }), // 别的会话
      write({ commandId: "cmd_user_1", by: "user" }),
    ];
    expect(savedMemoryCount(compaction(), writes)).toBe(2);
    expect(compactionDividerText(compaction(), 2)).toBe("压缩（自动）：120k → 30k token，存了 2 条记忆，花费 $0.12");
    expect(compactionDividerText(compaction({ trigger: "emergency", memoryFlush: "skipped" }), 0)).toContain("压缩（紧急）");
    expect(compactionDividerText(compaction({ trigger: "manual" }), 0)).toContain("压缩（手动）");
  });

  it("记忆工具的卡片标题：create 的编号在结果里，其余在参数里；档案工具链到档案", () => {
    expect(memoryToolSummary("memory_create", { title: "部署流程" }, "已存为 mem_abc（第 1 版）。")).toEqual({ op: "新建记忆", title: "部署流程", memoryId: "mem_abc" });
    expect(memoryToolSummary("memory_update", { memoryId: "mem_2", title: "新" }, null)).toEqual({ op: "修改记忆", title: "新", memoryId: "mem_2" });
    expect(memoryToolSummary("memory_delete", { memoryId: "mem_2" }, null)?.memoryId).toBe("mem_2");
    expect(memoryToolSummary("user_profile_update", { body: "x" }, null)?.memoryId).toBe("profile");
    expect(memoryToolSummary("work_order_create", {}, null)).toBeNull();
  });
});

describe("缓存（m3-spec 8.3）", () => {
  it("记忆、使用次数、写入、仓库、档案、压缩的事件各自更新对应的缓存", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } });
    qc.setQueryData(qk.memory("mem_1"), { memory: memory(), usage: null });
    qc.setQueryData(qk.memoryRepos(), listOf([{ id: "dot_1", headRev: 1, committedRev: 1, headOid: null, lastError: null, updatedAt: AT } satisfies MemoryRepo]));
    qc.setQueryData(qk.userProfile(), profile());
    qc.setQueryData(qk.dotCompactions("dot_1"), listOf<DotCompactionListItem>([]));
    qc.setQueryData(qk.memories("dot_1", { q: "部署" }), listOf([listItem()]));

    const m = memory({ rev: 4, title: "部署流程（新）" });
    const ops = planCacheOps(stored({ type: "memory.updated", payload: m }));
    expect(ops).toContainEqual({ op: "invalidate", key: ["memories", "dot_1"] });
    expect(ops).toContainEqual({ op: "invalidate", key: qk.memoryIndex("dot_1") });
    applyCacheOps(qc, ops);
    expect(qc.getQueryData<{ memory: Memory }>(qk.memory("mem_1"))?.memory.rev).toBe(4);
    expect(qc.getQueryState(qk.memories("dot_1", { q: "部署" }))?.isInvalidated).toBe(true);

    applyCacheOps(qc, planCacheOps(stored({ type: "memory_usage.updated", payload: { id: "mem_1", dotId: "dot_1", useCount: 7, lastUsedAt: AT } })));
    expect(qc.getQueryData<{ usage: { useCount: number } }>(qk.memory("mem_1"))?.usage.useCount).toBe(7);

    expect(planCacheOps(stored({ type: "memory_write.recorded", payload: write() }))).toEqual([{ op: "invalidate", key: ["memoryWrites"] }]);

    applyCacheOps(qc, planCacheOps(stored({ type: "memory_repo.updated", payload: { id: "dot_1", headRev: 2, committedRev: 1, headOid: null, lastError: "磁盘满", updatedAt: AT } })));
    expect(qc.getQueryData<{ items: MemoryRepo[] }>(qk.memoryRepos())?.items[0]?.lastError).toBe("磁盘满");

    applyCacheOps(qc, planCacheOps(stored({ type: "user_profile.updated", payload: profile({ rev: 4, updatedBy: "user" }) })));
    expect(qc.getQueryData<UserProfile>(qk.userProfile())?.rev).toBe(4);

    applyCacheOps(qc, planCacheOps(stored({ type: "dot_compaction.updated", payload: compaction({ status: "summarizing" }) })));
    expect(qc.getQueryData<{ items: DotCompactionListItem[] }>(qk.dotCompactions("dot_1"))?.items.map((c) => c.status)).toEqual(["summarizing"]);
    // 别的 Dot 的压缩不进这个列表
    applyCacheOps(qc, planCacheOps(stored({ type: "dot_compaction.updated", payload: compaction({ id: "dcp_9", dotId: "dot_9" }) })));
    expect(qc.getQueryData<{ items: DotCompactionListItem[] }>(qk.dotCompactions("dot_1"))?.items).toHaveLength(1);
  });
});

describe("记忆页（服务端渲染）", () => {
  const fillDot = (qc: QueryClient) => {
    qc.setQueryData(qk.dots(), listOf([dotItem(), dotItem({ id: "dot_c", name: "总", role: "chief" })]));
    qc.setQueryData(qk.memories("dot_1", {}), listOf([listItem(), listItem({ id: "mem_2", title: "旧办法", status: "deleted", useCount: 0 })]));
    qc.setQueryData(qk.memory("mem_1"), { memory: memory(), usage: { id: "mem_1", dotId: "dot_1", useCount: 5, lastUsedAt: AT } });
    qc.setQueryData(qk.memoryRepos(), listOf([{ id: "dot_1", headRev: 5, committedRev: 4, headOid: null, lastError: "磁盘满", updatedAt: AT }]));
  };

  it("归档记忆可查看和清理，旧链接不能新建、修改或撤销", () => {
    const render = setup((qc) => {
      fillDot(qc);
      qc.setQueryData(qk.dots(), empty);
      qc.setQueryData(qk.dot("dot_1"), dot({ archivedAt: AT, currentSessionId: null }));
      qc.setQueryData(qk.memoryWrites({ scope: "dot_1" }), paged([write()]));
      qc.setQueryData(qk.memoryWrites({ memoryId: "mem_1" }), paged([write()]));
    });
    const page = (memoryId: string | null, history = false, creating = false) =>
      render(createElement(MemoryPage, { route: { page: "memory", target: { kind: "dot", dotId: "dot_1", memoryId, history, creating } } }));
    const detail = page("mem_1");
    for (const t of ["已归档", "pnpm build", "清除泄露", "更多操作"]) expect(detail).toContain(t);
    for (const t of ["添加记忆", "修改</button>", "Dot 看到的索引"]) expect(detail).not.toContain(t);
    expect(page(null, false, true)).not.toContain("新建记忆");
    for (const history of [page(null, true), page("mem_1", true)]) {
      expect(history).toContain("前后对比");
      expect(history).not.toContain("撤销</button>");
    }
  });

  it("旧的设置链接不自动选中同名新 Dot，混用两者编号也不打开记忆", () => {
    const render = setup((qc) => {
      fillDot(qc);
      qc.setQueryData(qk.dots(), listOf([dotItem({ id: "dot_new" })]));
      qc.setQueryData(qk.archivedDots(), listOf([dotItem({ archivedAt: AT })]));
    });
    const settings = render(createElement(DotsSettings, { itemId: "dot_1" }));
    expect(settings).toContain("请重新选择");
    expect(settings).not.toContain("归档「前端 Dot」");
    const detail = render(createElement(MemoryPage, { route: { page: "memory", target: { kind: "dot", dotId: "dot_new", memoryId: "mem_1", creating: false, history: false } } }));
    expect(detail).toContain("这条记忆不属于当前 Dot");
    expect(detail).not.toContain("pnpm build");
  });

  it("左边总 Dot 在前和用户档案；中间列表带搜索、筛选、排序、显示已删除；右边全文、修改、删除；仓库落后的提示", () => {
    const out = setup(fillDot)(createElement(MemoryPage, { route: { page: "memory", target: { kind: "dot", dotId: "dot_1", memoryId: "mem_1", creating: false, history: false } } }));
    expect(out.indexOf(">总<")).toBeLessThan(out.indexOf(">前端 Dot<"));
    expect(out).toContain('href="#/memory/profile"');
    for (const s of ["搜索记忆", "全部类型", "用得多的在前", "显示已删除的", "用过 5 次", "已删除", "pnpm build", "修改", "删除", "读过 5 次", "git 历史落后了：磁盘满"]) expect(out, s).toContain(s);
    expect(out).toContain('href="#/memory/dot_1/mem_1?tab=history"');
  });

  it("没选记忆时有\"Dot 看到的索引\"；历史标签页列写入，每条有撤销", () => {
    const render = setup((qc) => {
      fillDot(qc);
      qc.setQueryData(qk.memoryWrites({ scope: "dot_1" }), paged([write({ id: "mwr_2", rev: 2, by: "dot", byDotId: "dot_c" }), write({ id: "mwr_1", rev: 1, by: "user", byDotId: null, op: "create", reason: "" })]));
    });
    const none = render(createElement(MemoryPage, { route: { page: "memory", target: { kind: "dot", dotId: "dot_1", memoryId: null, creating: false, history: false } } }));
    expect(none).toContain("Dot 看到的索引");
    const hist = render(createElement(MemoryPage, { route: { page: "memory", target: { kind: "dot", dotId: "dot_1", memoryId: null, creating: false, history: true } } }));
    expect(hist.match(/>撤销<\/button>/g)).toHaveLength(2);
    for (const s of ["总 Dot", "你", "修改", "新建", "理由：补上部署的步骤", "没有写理由", "前后对比"]) expect(hist, s).toContain(s);
  });

  it("新建的表单：类型、标题、描述、正文、来源", () => {
    const out = setup(fillDot)(createElement(MemoryPage, { route: { page: "memory", target: { kind: "dot", dotId: "dot_1", memoryId: null, creating: true, history: false } } }));
    for (const s of ["新建记忆", "类型", "标题", "描述", "正文（0 / 8000 字）", "来源", "外部内容"]) expect(out, s).toContain(s);
  });

  it("409：提示已经被改过，给重新加载和看看改了什么", () => {
    const err = new ApiRequestError(409, "conflict", "这条记忆已经被改过（现在是第 4 版），请重新加载", { currentRev: 4 });
    const out = setup()(createElement(SaveError, { error: err, onReload: () => {}, historyHref: "#/memory/dot_1/mem_1?tab=history" }));
    expect(out).toContain("已经被改过");
    expect(out).toContain("现在是第 4 版");
    expect(out).toContain("重新加载");
    expect(out).toContain('href="#/memory/dot_1/mem_1?tab=history"');
    expect(out).toContain("看看改了什么");
    const other = setup()(createElement(SaveError, { error: new ApiRequestError(400, "bad_request", "标题重名"), onReload: () => {}, historyHref: "#" }));
    expect(other).toContain("标题重名");
    expect(other).not.toContain("重新加载");
  });

  it("撤销按钮在历史里；档案的历史同样", () => {
    const out = setup((qc) => qc.setQueryData(qk.memoryWrites({ scope: "profile" }), paged([write({ id: "mwr_p3", scope: "profile", memoryId: null, op: "profile", byDotId: "dot_c", after: { body: "x" } })])))(
      createElement(WriteHistory, { filter: { scope: "profile" }, chiefId: "dot_c", profile: profile(), onReload: () => {} }),
    );
    expect(out).toContain("改档案");
    expect(out).toContain("总 Dot");
    expect(out).toContain(">撤销</button>");
  });
});

describe("用户档案（m3-spec 5.3）", () => {
  const fill = (p: UserProfile) => (qc: QueryClient) => {
    qc.setQueryData(qk.userProfile(), p);
    qc.setQueryData(qk.memoryWrite("mwr_p3"), { write: write({ id: "mwr_p3", scope: "profile", memoryId: null, op: "profile", reason: "记下称呼" }), previous: null });
  };

  it("总 Dot 改过：顶上提示时间和理由，确认档案能点；字数和上限", () => {
    const out = setup(fill(profile()))(createElement(ProfileView, { history: false, chiefId: "dot_c" }));
    expect(out).toMatch(/总 Dot 在 [^<]+ 改过，理由：记下称呼/);
    expect(out).toContain("5 / 4000 字");
    expect(buttonTag(out, "确认档案")).not.toContain("disabled");
    expect(out).toContain("第 3 版");
  });

  it("最后是你保存的：没有提示，确认档案不能点", () => {
    const out = setup(fill(profile({ updatedBy: "user", updatedByDotId: null })))(createElement(ProfileView, { history: false, chiefId: "dot_c" }));
    expect(out).not.toContain("改过，理由");
    expect(buttonTag(out, "确认档案")).toContain("disabled");
    expect(out).toContain("最后由你");
  });
});

describe("Dot 对话页（m3-spec 9.2）", () => {
  it("头部：上下文 N / 触发点 M，正在压缩的阶段徽标，现在压缩和新开会话", () => {
    const render = setup((qc) => {
      qc.setQueryData(qk.dots(), listOf([dotItem()]));
      qc.setQueryData(qk.dotCompactions("dot_1"), listOf([compaction({ status: "summarizing" })]));
    });
    const s = dotSession({ id: "dss_1", lastContextTokens: 90_000 });
    const busy = render(createElement(DotHeader, { dot: dot({ compacting: true }), sessions: [s], viewingId: "dss_1" }));
    expect(busy).toContain("上下文 90k / 触发点 120k");
    expect(busy).toContain("正在压缩：生成摘要");
    expect(buttonTag(busy, "现在压缩")).toContain("disabled");
    expect(buttonTag(busy, "新开会话")).toContain("disabled");
    const idle = setup((qc) => {
      qc.setQueryData(qk.dots(), listOf([dotItem()]));
      qc.setQueryData(qk.dotCompactions("dot_1"), listOf([compaction()]));
    })(createElement(DotHeader, { dot: dot(), sessions: [s], viewingId: "dss_1" }));
    expect(idle).not.toContain("正在压缩");
    expect(buttonTag(idle, "现在压缩")).not.toContain("disabled");
  });

  it("不再有用量提醒的横幅；context_full 横幅照 7.9，按钮是重试压缩和新开会话", () => {
    const body = "前端 Dot 紧急压缩后仍然放不下这一批（约 210k token，窗口 200k）。可以点“重试压缩”，或者“新开会话”从头开始。";
    const render = setup((qc) =>
      qc.setQueryData(
        qk.notifications({ status: "unread" }),
        listOf([notification({ id: "n1", kind: "usage_warning" }), notification({ id: "n2", kind: "context_full", body })]),
      ),
    );
    const s = dotSession({ id: "dss_1", toolsetVersion: 3 });
    const warned = render(createElement(DotBanners, { dot: dot({ usageWarned: true }), current: s }));
    expect(warned).not.toContain("用量提醒");
    const full = render(createElement(DotBanners, { dot: dot({ status: "context_full" }), current: s }));
    expect(full).toContain(body);
    expect(full).toContain(">重试压缩</button>");
    expect(full).toContain(">新开会话</button>");
  });

  it("自动压缩失败到上限的横幅（7.8）", () => {
    const render = setup((qc) => qc.setQueryData(qk.dotCompactions("dot_1"), listOf([compaction({ sessionId: "dss_1", status: "failed", error: "摘要请求超时" })])));
    const out = render(createElement(DotBanners, { dot: dot(), current: dotSession({ id: "dss_1", toolsetVersion: 3, compactFailures: 3 }) }));
    expect(out).toContain("自动压缩已经失败 3 次，不再自动重试：摘要请求超时");
  });

  it("压缩出来的会话：分隔线、种子消息折叠、带过去的原话；记忆工具的卡片链到记忆页", () => {
    const seedText = [
      `<<od:${NONCE}:batch ${AT}>>`,
      `<<od:${NONCE}:item source=platform kind=compaction>>`,
      "这是压缩后的新会话。",
      `<<od:${NONCE}:item source=dot kind=compaction_summary from_dot=dot_1 compaction=dcp_1>>`,
      "## 摘要",
      `<<od:${NONCE}:item source=user kind=earlier_user_message delivery=dlv_1 at=${AT}>>`,
      "以后部署前先跑测试",
      `<<od:${NONCE}:end>>`,
    ].join("\n");
    const messages: DotMessage[] = [
      dotMessage({ ordinal: 0, message: { role: "user", content: seedText, timestamp: 0 } }),
      dotMessage({
        ordinal: 1,
        role: "assistant",
        message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "memory_create", arguments: { title: "部署流程" } }], stopReason: "toolUse" },
      }),
      dotMessage({ ordinal: 2, role: "toolResult", message: { role: "toolResult", toolCallId: "c1", toolName: "memory_create", content: [{ type: "text", text: "已存为 mem_abc（第 1 版）。" }] } }),
    ];
    const session = dotSession({ id: "dss_1", nonce: NONCE, compactionId: "dcp_1", parentSessionId: "dss_0", seedCount: 1 });
    const out = setup((qc) => {
      qc.setQueryData(qk.dotMessages("dot_1", "dss_1"), paged(messages));
      qc.setQueryData(qk.dotCompactions("dot_1"), listOf([compaction()]));
      qc.setQueryData(qk.memoryWrites({ scope: "dot_1" }), paged([write({ commandId: "cmd:dot:dss_0:10:0" }), write({ commandId: "cmd:dot:dss_0:11:0" })]));
    })(createElement(DotConversation, { dotId: "dot_1", sessionId: "dss_1", nonce: NONCE, showPending: false, session }));
    expect(out).toContain("压缩（自动）：120k → 30k token，存了 2 条记忆，花费 $0.12");
    expect(out).toContain('href="#/dots/dot_1/sessions/dss_0"');
    expect(out).toContain("摘要全文");
    expect(out).toContain("存记忆那一轮");
    expect(out).toContain("带过去的用户原话（1）");
    expect(out).toContain("种子消息（1 条）");
    // 种子消息在折叠区里（details 没有 open）
    expect(out).toMatch(/<details class="fold "><summary><span class="muted">种子消息/);
    expect(out).toContain('href="#/memory/dot_1/mem_abc"');
    expect(out).toContain("新建记忆：部署流程");
    const { seed, rest } = splitSeed(buildTranscript(messages), 1);
    expect(seed).toHaveLength(1);
    expect(rest).toHaveLength(1);
    expect(earlierUserItems(seed, NONCE).map((i) => i.text)).toEqual(["以后部署前先跑测试"]);
  });

  it("总 Dot 面板：每个专业 Dot 加\"记忆 N 条\"", () => {
    const out = setup((qc) => {
      qc.setQueryData(qk.dots(), listOf([dotItem({ id: "dot_c", role: "chief", name: "总" }), dotItem()]));
      qc.setQueryData(qk.workOrders({ issuerDotId: "dot_c" }), empty);
      qc.setQueryData(qk.infoTasks({ dotId: "dot_c" }), empty);
      qc.setQueryData(qk.memories("dot_1", {}), listOf([listItem(), listItem({ id: "mem_2" })]));
    })(createElement(ChiefSidePanel, { dotId: "dot_c" }));
    expect(out).toContain("记忆 2 条");
    expect(out).toContain('href="#/memory/dot_1"');
  });
});

describe("通知和设置", () => {
  it("总 Dot 改了档案的通知链到档案历史；压缩失败的链到对话页，附重试压缩", () => {
    const render = setup((qc) => qc.setQueryData(qk.dot("dot_1"), dot()));
    const p = render(createElement(NotificationCard, { notification: notification({ kind: "user_profile_changed", title: "总 Dot 改了用户档案" }) }));
    expect(p).toContain('href="#/memory/profile?tab=history"');
    const c = render(createElement(NotificationCard, { notification: notification({ kind: "compaction_failed", body: "前端 Dot 压缩失败：超时。它会在原来的会话上继续。" }) }));
    expect(c).toContain('href="#/dots/dot_1"');
    expect(c).toContain(">重试压缩</button>");
  });

  it("设置 → 记忆和压缩：三组，标签是压缩触发点和硬上限，写了默认值", () => {
    const out = setup()(createElement(MemorySettings));
    for (const s of ["压缩触发点", "硬上限", "保留的原文（token）", "自动压缩连续失败几次后不再自动重试", "每条记忆的字数上限", "用户档案的字数上限", "默认 20,000"]) expect(out, s).toContain(s);
  });

  it("设置 → 记忆和压缩：旧版本存下的超出新范围的值不让浏览器挡住提交（form 带 novalidate），也不报问题（审查补充）", () => {
    const legacy = {
      ...DEFAULT_SETTINGS,
      compaction: { ...DEFAULT_SETTINGS.compaction, reserveTokens: 100_000, summaryMaxChars: 500 },
    };
    const out = setup((qc) => qc.setQueryData(qk.settings(), legacy))(createElement(MemorySettings));
    expect(out).toMatch(/<form class="form" novalidate=""/i);
    // 输入框还带着上下限（数字框是带千分位的文字框：上下限在 aria-valuemax 上，浏览器的提示由 setCustomValidity 给），旧值本身不算这一页的问题
    expect(out).toContain('aria-valuemax="65536"');
    expect(out).not.toContain("不能大于 65536");
    expect(out).not.toContain("不能小于 1000");
  });
});

describe("清除泄露报错之后（审查补充）", () => {
  it("这一页把缓存全部作废：库可能已经改写过，又没有 leak.purged", () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
    qc.setQueryData(qk.dots(), listOf([dotItem()]));
    invalidateAfterPurgeError(qc);
    expect(qc.getQueryState(qk.settings())?.isInvalidated).toBe(true);
    expect(qc.getQueryState(qk.dots())?.isInvalidated).toBe(true);
  });
});

describe("审查修复", () => {
  it("只有 conflict（或带 currentRev）才算被改过；别的 409 照常显示服务端的原话", () => {
    expect(isConflict(new ApiRequestError(409, "conflict", "这条记忆已经被改过（现在是第 4 版），请重新加载", { currentRev: 4 }))).toBe(true);
    expect(isConflict(new ApiRequestError(409, "conflict", "x"))).toBe(true);
    const same = new ApiRequestError(409, "invalid_state", "已有同名的记忆 mem_x");
    const limit = new ApiRequestError(409, "limit_exceeded", "这个 Dot 的记忆已经到上限");
    expect(isConflict(same)).toBe(false);
    expect(isConflict(limit)).toBe(false);
    expect(isConflict(new ApiRequestError(409, "rejected", "x"))).toBe(false);
    const render = setup();
    for (const err of [same, limit]) {
      const out = render(createElement(SaveError, { error: err, onReload: () => undefined }));
      expect(out).toContain(err.message);
      expect(out).not.toContain("已经被改过");
      expect(out).not.toContain("重新加载");
    }
    expect(render(createElement(SaveError, { error: new ApiRequestError(409, "conflict", "x", { currentRev: 4 }), onReload: () => undefined }))).toContain("已经被改过");
  });

  it("通知上的重试压缩：只在 Dot 现在还需要时给", () => {
    expect(compactRetryAllowed("context_full", dot({ status: "context_full" }))).toBe(true);
    // 旧的 context_full 通知：Dot 后来新开会话、已经好了
    expect(compactRetryAllowed("context_full", dot({ status: "idle" }))).toBe(false);
    expect(compactRetryAllowed("compaction_failed", dot())).toBe(true);
    expect(compactRetryAllowed("compaction_failed", dot({ compacting: true }))).toBe(false);
    expect(compactRetryAllowed("compaction_failed", dot({ rotating: true }))).toBe(false);
    expect(compactRetryAllowed("compaction_failed", dot({ currentSessionId: null }))).toBe(false);
    expect(compactRetryAllowed("compaction_failed", undefined)).toBe(false);
    expect(compactRetryAllowed("usage_warning", dot())).toBe(false);

    const card = (d: ReturnType<typeof dot> | null, kind: "compaction_failed" | "context_full") =>
      setup((qc) => {
        if (d) qc.setQueryData(qk.dot("dot_1"), d);
      })(createElement(NotificationCard, { notification: notification({ kind, status: "read" }) }));
    expect(card(dot({ status: "idle" }), "context_full")).not.toContain("重试压缩");
    expect(card(dot({ status: "idle" }), "context_full")).toContain('href="#/dots/dot_1"');
    expect(card(dot({ status: "context_full" }), "context_full")).toContain(">重试压缩</button>");
    expect(card(dot({ compacting: true }), "compaction_failed")).not.toContain("重试压缩");
    expect(card(null, "compaction_failed")).not.toContain("重试压缩");
  });

  it("通知上的重试压缩先确认，取消就不发", () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", { confirm });
    try {
      const go = vi.fn();
      // 和对话页共用同一个确认
      confirmCompact(go);
      expect(confirm).toHaveBeenCalledWith(COMPACT_NOW_CONFIRM);
      expect(go).not.toHaveBeenCalled();
      confirm.mockReturnValue(true);
      confirmCompact(go);
      expect(go).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("压缩记录不按列表顺序：取开始时间最近的那次失败", () => {
    const s = dotSession({ id: "dss_1", compactFailures: 3 });
    // SSE 推来的新记录追加在末尾：旧的在前
    const list = [
      compaction({ id: "old", sessionId: "dss_1", status: "failed", error: "旧原因", startedAt: "2026-11-15T09:00:00.000Z" }),
      compaction({ id: "new", sessionId: "dss_1", status: "failed", error: "新原因", startedAt: "2026-11-15T11:00:00.000Z" }),
    ];
    expect(autoFailLimitText(s, 3, list)).toBe("自动压缩已经失败 3 次，不再自动重试：新原因");
    expect(lastFailedCompaction(list)?.id).toBe("new");
    expect(newestFirst(list).map((c) => c.id)).toEqual(["new", "old"]);
    expect(lastFailedCompaction([compaction()])).toBeNull();
  });

  it("搜索时排序默认按相关程度，选了最近更新就明确带上", () => {
    expect(effectiveMemorySort("", "")).toBe("updated");
    expect(effectiveMemorySort("部署", "")).toBe("relevance");
    expect(effectiveMemorySort("", "relevance")).toBe("updated");
    expect(effectiveMemorySort("部署", "updated")).toBe("updated");
    expect(memoryListFilter("部署", "", "relevance", false)).toEqual({ q: "部署" });
    expect(memoryListFilter("部署", "", "updated", false)).toEqual({ q: "部署", sort: "updated" });
    expect(memoryListFilter("", "", "updated", false)).toEqual({});
    expect(memoryListFilter("部署", "", "title", false)).toEqual({ q: "部署", sort: "title" });
  });

  it("撤销遇到 409 后的重新加载：清掉错误、重新拉历史，外面没有要做的也行", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } });
    qc.setQueryData(qk.memoryWrites({ scope: "dot_1" }), paged([write()]));
    qc.setQueryData(qk.userProfile(), profile());
    const reset = vi.fn();
    reloadAfterRevertConflict(qc, reset);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(qc.getQueryState(qk.memoryWrites({ scope: "dot_1" }))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(qk.userProfile())?.isInvalidated).toBe(true);
    const outer = vi.fn();
    reloadAfterRevertConflict(qc, reset, outer);
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it("压缩触发点跟着设置、模型、当前会话、新 Dot 重新拉；用过记忆后索引重新拉", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } });
    const fresh = () => qc.setQueryData(qk.dots(), listOf([dotItem()]));
    const stale = () => qc.getQueryState(qk.dots())?.isInvalidated;

    fresh();
    applyCacheOps(qc, planCacheOps(stored({ type: "settings.updated", payload: DEFAULT_SETTINGS })));
    expect(stale()).toBe(true);

    fresh();
    applyCacheOps(qc, planCacheOps(stored({ type: "dot.updated", payload: dot({ status: "running" }) })));
    expect(stale()).toBe(false);
    expect(qc.getQueryData<{ items: DotListItem[] }>(qk.dots())?.items[0]?.compactionTrigger).toBe(120_000);

    fresh();
    applyCacheOps(qc, planCacheOps(stored({ type: "dot.updated", payload: dot({ model: { ...DOT_MODEL, contextWindow: 8_000 } }) })));
    expect(stale()).toBe(true);

    fresh();
    applyCacheOps(qc, planCacheOps(stored({ type: "dot.updated", payload: dot({ currentSessionId: "dss_2" }) })));
    expect(stale()).toBe(true);

    // 外部大脑只改了窗口覆盖（不接替，m5-spec 2.11）：触发点马上按新窗口算，列表也重新拉。
    const codex = { kind: "codex", runtimeId: "rt:codex", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } as const;
    qc.setQueryData(qk.dots(), listOf([dotItem({ model: null, brain: codex })]));
    applyCacheOps(qc, planCacheOps(stored({ type: "dot.updated", payload: dot({ model: null, brain: { ...codex, contextWindow: 100_000 } }) })));
    expect(stale()).toBe(true);

    fresh();
    applyCacheOps(qc, planCacheOps(stored({ type: "dot.created", payload: dot({ id: "dot_9" }) })));
    expect(stale()).toBe(true);

    qc.setQueryData(qk.memoryIndex("dot_1"), { total: 1, shown: 1, bytes: 10, truncated: false, text: "x" });
    applyCacheOps(qc, planCacheOps(stored({ type: "memory_usage.updated", payload: { id: "mem_1", dotId: "dot_1", useCount: 7, lastUsedAt: AT } })));
    expect(qc.getQueryState(qk.memoryIndex("dot_1"))?.isInvalidated).toBe(true);
  });

  it("记忆页用自己的版式类，不用行内的列宽", () => {
    const out = setup((qc) => qc.setQueryData(qk.dots(), listOf([dotItem()])))(createElement(MemoryPage, { route: { page: "memory", target: { kind: "profile", history: false } } }));
    expect(out).toContain('class="mem-page"');
    expect(out).not.toContain("grid-template-columns");
  });
});
