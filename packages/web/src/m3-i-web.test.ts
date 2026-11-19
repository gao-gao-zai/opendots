// SPDX-License-Identifier: GPL-3.0-or-later
// I 块：网页和 D2 写的数据对齐（m3-spec 7.1、7.8、7.9、9.2）——
// 模型没报上下文窗口时的提示；context_full 横幅取最近的那条通知，通知之后你点"重试压缩"又失败时按这次失败写；
// 分隔线的"存了 K 条"在写入分页里读到这次压缩为止；存记忆那一轮被截停时的说法。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type { DotCompaction, DotListItem, MemoryWrite } from "@opendots/contracts";
import { qk } from "./api/keys.ts";
import { ServicesContext } from "./api/services.ts";
import type { Services } from "./api/services.ts";
import { DotBanners, DotHeader } from "./pages/dots/DotHeader.tsx";
import {
  compactionDividerText,
  contextFullText,
  latestContextFullNotice,
  noContextWindowText,
  savedMemoryCount,
  writesCoverCompaction,
} from "./pages/dots/compaction.ts";
import { dot, notification } from "./test/fixtures.ts";
import { dotSession } from "./test/m2-f-fixtures.ts";

const AT = "2026-11-15T10:00:00.000Z";
const at = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
const listOf = <T,>(items: T[]) => ({ items, nextCursor: null });
const empty = listOf([]);
const dotItem = (over: Partial<DotListItem> = {}): DotListItem => ({ ...dot(), toolsetVersion: 3, compactionTrigger: 120_000, contextWindow: 150_000, ...over });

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
    summary: null,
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

function write(over: Partial<MemoryWrite> = {}): MemoryWrite {
  return {
    id: "mwr_1",
    scope: "dot_1",
    rev: 1,
    memoryId: "mem_1",
    op: "create",
    by: "dot",
    byDotId: "dot_1",
    reason: "压缩前存一下",
    revertOf: null,
    prevWriteId: null,
    after: { type: "fact", title: "t", description: "d", body: "b", origin: "self", originRef: null },
    commandId: "cmd:dot:dss_0:11:0",
    at: AT,
    ...over,
  };
}

function setup(fill: (qc: QueryClient) => void = () => {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  qc.setQueryData(qk.dots(), empty);
  qc.setQueryData(qk.notifications({ status: "unread" }), empty);
  qc.setQueryData(qk.dotCompactions("dot_1"), empty);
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

describe("模型没报上下文窗口时的提示（m3-spec 7.1 末段、9.2）", () => {
  it("窗口为 0：按列表上的触发点（就是 warnAbsoluteTokens）提示；没有会话时按设置；窗口已知、没读到列表时不提示", () => {
    expect(noContextWindowText({ contextWindow: 0, compactionTrigger: 150_000 }, 150_000)).toBe("这个模型没有上下文窗口信息，按 150k token 触发压缩");
    expect(noContextWindowText({ contextWindow: 0, compactionTrigger: null }, 90_000)).toBe("这个模型没有上下文窗口信息，按 90k token 触发压缩");
    expect(noContextWindowText({ contextWindow: 0, compactionTrigger: null }, undefined)).toBeNull();
    expect(noContextWindowText({ contextWindow: 128_000, compactionTrigger: 102_400 }, 150_000)).toBeNull();
    expect(noContextWindowText(undefined, 150_000)).toBeNull();
    // SSE 的 dot.created 先放进列表的 Dot 没有 contextWindow（重新拉取 GET /dots 之前）：不当成没有窗口
    const bare = { ...dot(), toolsetVersion: null, compactionTrigger: null } as unknown as DotListItem;
    expect(noContextWindowText(bare, 150_000)).toBeNull();
  });

  it("Dot 对话页的头部显示这句，窗口已知时不显示；照样能点现在压缩", () => {
    const s = dotSession({ id: "dss_1", lastContextTokens: 9_000, toolsetVersion: 3 });
    const render = (item: DotListItem) => setup((qc) => qc.setQueryData(qk.dots(), listOf([item])))(createElement(DotHeader, { dot: dot(), sessions: [s], viewingId: "dss_1" }));
    const zero = render(dotItem({ contextWindow: 0, compactionTrigger: DEFAULT_SETTINGS.usage.warnAbsoluteTokens }));
    expect(zero).toContain(`这个模型没有上下文窗口信息，按 ${DEFAULT_SETTINGS.usage.warnAbsoluteTokens / 1000}k token 触发压缩`);
    expect(zero).toContain(">现在压缩</button>");
    expect(render(dotItem())).not.toContain("没有上下文窗口信息");
  });
});

describe("context_full 横幅照最近的事（m3-spec 7.8、7.9）", () => {
  it("取这个 Dot 最近的一条 context_full 通知，不看列表顺序", () => {
    const list = [
      notification({ id: "n_old", kind: "context_full", body: "旧的说法", createdAt: at(0) }),
      notification({ id: "n_other", kind: "context_full", dotId: "dot_2", body: "别的 Dot", createdAt: at(9) }),
      notification({ id: "n_kind", kind: "compaction_failed", body: "压缩失败", createdAt: at(8) }),
      notification({ id: "n_new", kind: "context_full", body: "新的说法", createdAt: at(5) }),
    ];
    expect(latestContextFullNotice(list, "dot_1")?.id).toBe("n_new");
    expect(latestContextFullNotice(list, "dot_3")).toBeNull();
  });

  it("通知之后又有一次压缩失败（重试压缩没成功，Dot 留在 context_full）：按这次失败写", () => {
    const notice = { body: "前端 Dot 紧急压缩后仍然放不下这一批（约 210000 token，窗口 200000）。", createdAt: at(1) };
    const retried = { error: "摘要请求超时", tokensBefore: 210_000, startedAt: at(2) };
    // 横幅照旧（7.8）：通知的说法不变，后面接上重试失败的原因
    expect(contextFullText("前端 Dot", notice, retried)).toBe(`${notice.body}最近一次重试压缩没有成功：摘要请求超时。`);
    // 紧急压缩失败本身：压缩开始在通知之前，照通知的说法
    expect(contextFullText("前端 Dot", notice, { ...retried, startedAt: at(0) })).toBe(notice.body);
    expect(contextFullText("前端 Dot", notice, null)).toBe(notice.body);
  });

  it("横幅：两条没读的 context_full 通知（旧的在前），显示新的那条", () => {
    const out = setup((qc) => {
      qc.setQueryData(
        qk.notifications({ status: "unread" }),
        listOf([
          notification({ id: "n1", kind: "context_full", body: "前端 Dot 一小时内已经压缩了 6 次。", createdAt: at(0) }),
          notification({ id: "n2", kind: "context_full", body: "前端 Dot 紧急压缩后仍然放不下这一批（约 9000 token）。", createdAt: at(30) }),
        ]),
      );
    })(createElement(DotBanners, { dot: dot({ status: "context_full" }), current: dotSession({ id: "dss_1", toolsetVersion: 3 }) }));
    expect(out).toContain("紧急压缩后仍然放不下这一批（约 9000 token）");
    expect(out).not.toContain("一小时内已经压缩了 6 次");
  });

  it("横幅：重试压缩失败了（compaction_failed，状态不变），横幅照旧，后面接上这次失败的原因", () => {
    const out = setup((qc) => {
      qc.setQueryData(qk.notifications({ status: "unread" }), listOf([notification({ id: "n1", kind: "context_full", body: "旧的说法。", createdAt: at(0) })]));
      qc.setQueryData(
        qk.dotCompactions("dot_1"),
        listOf([compaction({ id: "dcp_retry", trigger: "manual", sessionId: "dss_1", status: "failed", error: "窗口 8000 token，放不下摘要请求", startedAt: at(5), newSessionId: null })]),
      );
    })(createElement(DotBanners, { dot: dot({ status: "context_full" }), current: dotSession({ id: "dss_1", toolsetVersion: 3 }) }));
    expect(out).toContain("旧的说法。最近一次重试压缩没有成功：窗口 8000 token，放不下摘要请求。");
  });
});

describe("会话分隔线的数据（m3-spec 7.4、7.10、9.2）", () => {
  it("写入分页读到早于这次压缩的一条（或者读完）才算读全", () => {
    const c = compaction({ startedAt: at(10) });
    expect(writesCoverCompaction(c, [write({ at: at(20) }), write({ at: at(11) })], true)).toBe(false);
    expect(writesCoverCompaction(c, [write({ at: at(20) }), write({ at: at(9) })], true)).toBe(true);
    expect(writesCoverCompaction(c, [], true)).toBe(false);
    expect(writesCoverCompaction(c, [write({ at: at(20) })], false)).toBe(true);
  });

  it("存记忆那一轮被截停：照数存下的，注明截停；重启时截停、没记 flushFromOrdinal 的是 0 条", () => {
    const cut = compaction({ memoryFlush: "cut_short" });
    expect(compactionDividerText(cut, savedMemoryCount(cut, [write()]))).toBe("压缩（自动）：120k → 30k token，存了 1 条记忆（存记忆那一轮被截停），花费 $0.12");
    const before = compaction({ memoryFlush: "cut_short", flushFromOrdinal: null });
    expect(savedMemoryCount(before, [write()])).toBe(0);
    expect(compactionDividerText(compaction({ memoryFlush: "skipped", trigger: "emergency", flushFromOrdinal: null }), 0)).toBe(
      "压缩（紧急）：120k → 30k token，没有存记忆，花费 $0.12",
    );
  });
});
