// SPDX-License-Identifier: GPL-3.0-or-later
// I 块：网页和 D2 写的数据对齐（m3-spec 7.1、7.8、7.9、9.2）——
// 模型没报上下文窗口时的提示；context_full 横幅取最近的那条通知，通知之后你点"重试压缩"又失败时按这次失败写；
// 分隔线的"存了 K 条"在写入分页里读到这次压缩为止；存记忆那一轮被截停时的说法；
// 外部大脑新开会话接替时，MCP 编号没有消息序号，按旧会话存记忆那一轮的消息数（m5-spec 2.12）。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type { DotCompaction, DotListItem, DotMessage, MemoryWrite } from "@opendots/contracts";
import { qk } from "./api/keys.ts";
import { ServicesContext } from "./api/services.ts";
import type { Services } from "./api/services.ts";
import { CompactionDivider } from "./pages/dots/DotConversation.tsx";
import { DotBanners, DotHeader } from "./pages/dots/DotHeader.tsx";
import {
  compactionDividerText,
  contextFullText,
  latestContextFullNotice,
  needsFlushMessages,
  noContextWindowText,
  savedMemoryCount,
  writesCoverCompaction,
} from "./pages/dots/compaction.ts";
import { dot, dotMessage, notification } from "./test/fixtures.ts";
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

describe("外部大脑新开会话接替时的\"存了 K 条\"（m5-spec 2.5、2.12）", () => {
  // 外部大脑经 MCP 调工具：cmd:dot:<会话>:mcp:<代数>:<MCP 会话序号>:<sha16>
  const mcp = (n: number, session = "dss_0") => `cmd:dot:${session}:mcp:2:1:${n.toString(16).padStart(16, "0")}`;
  // 压缩在 at(0) 开始；正在跑的那一轮做完，存记忆那一批 at(5) 落库，序号 10
  const handover = compaction({ method: "handover", startedAt: at(0), flushFromOrdinal: 10 });
  const flushBatch = dotMessage({ sessionId: "dss_0", ordinal: 10, role: "user", createdAt: at(5), message: { role: "user", content: [{ type: "text", text: "存记忆" }] } });
  const toolResult = (ordinal: number, createdAt: string, commandId?: string): DotMessage =>
    dotMessage({
      sessionId: "dss_0",
      ordinal,
      role: "toolResult",
      createdAt,
      message: {
        role: "toolResult",
        toolCallId: `c${ordinal}`,
        toolName: "memory_create",
        content: [{ type: "text", text: "已存为 mem_x（第 1 版）。" }],
        ...(commandId ? { opendots: { commandId } } : {}),
      },
    });

  it("命令编号记在存记忆那一轮的工具结果上就算，写入比那一批先落库也算", () => {
    // MCP 调用走 HTTP、送达确认走事件队列：写入的时间可能早于那一批落库（极少见）
    const writes = [write({ id: "mwr_2", commandId: mcp(2), at: at(4) })];
    expect(savedMemoryCount(handover, writes, [flushBatch, toolResult(12, at(6), mcp(2))])).toBe(1);
    // 工具结果的 role 不是 toolResult 的不认
    const odd = { ...toolResult(12, at(6), mcp(2)), role: "assistant" };
    expect(savedMemoryCount(handover, writes, [flushBatch, odd])).toBe(0);
  });

  it("按时间：不早于存记忆那一批落库的都算（重启后工具结果对不上命令、没记编号）", () => {
    const writes = [write({ id: "mwr_3", commandId: mcp(3), at: at(7) }), write({ id: "mwr_2", commandId: mcp(2), at: at(5) })];
    expect(savedMemoryCount(handover, writes, [flushBatch, toolResult(12, at(6)), toolResult(14, at(7))])).toBe(2);
  });

  it("上一轮的写入（压缩开始之后、存记忆那一批之前）不算，即使它的工具结果带着编号", () => {
    const writes = [write({ id: "mwr_1", commandId: mcp(1), at: at(2) }), write({ id: "mwr_2", commandId: mcp(2), at: at(6) })];
    // 上一轮的工具结果序号在 flushFromOrdinal 之前：传进来也不认
    expect(savedMemoryCount(handover, writes, [toolResult(8, at(2), mcp(1)), flushBatch, toolResult(12, at(6), mcp(2))])).toBe(1);
  });

  it("别的会话的、档案的写入不算；API 编号照旧按消息序号", () => {
    const writes = [
      write({ id: "mwr_9", commandId: mcp(9, "dss_9"), at: at(7) }), // 别的会话
      write({ id: "mwr_p", commandId: mcp(4), memoryId: null, scope: "profile", at: at(7) }), // 档案
      write({ id: "mwr_a", commandId: "cmd:dot:dss_0:11:0", at: at(1) }), // API 大脑，序号 11
      write({ id: "mwr_b", commandId: "cmd:dot:dss_0:5:0", at: at(9) }), // API 大脑，序号 5，在那一轮之前
      write({ id: "mwr_u", commandId: "cmd_user_1", by: "user", at: at(9) }),
    ];
    expect(savedMemoryCount(handover, writes, [flushBatch, toolResult(12, at(7), mcp(9, "dss_9")), toolResult(13, at(7), mcp(4))])).toBe(1);
    // API 编号不看消息：老的两个参数照旧
    expect(savedMemoryCount(handover, writes)).toBe(1);
  });

  it("旧会话的消息还没读到时，MCP 写入先不算", () => {
    const writes = [write({ id: "mwr_2", commandId: mcp(2), at: at(6) })];
    expect(savedMemoryCount(handover, writes)).toBe(0);
    expect(savedMemoryCount(handover, writes, [])).toBe(0);
    // 读到的那一页没有序号 = flushFromOrdinal 的那条：按时间不算，按编号照算
    expect(savedMemoryCount(handover, writes, [toolResult(12, at(6))])).toBe(0);
    expect(savedMemoryCount(handover, writes, [toolResult(12, at(6), mcp(2))])).toBe(1);
  });

  it("只有读到旧会话的 MCP 记忆写入、而且存了记忆时才去读旧会话的消息（API 大脑的分隔线不多发请求）", () => {
    const api = [write({ commandId: "cmd:dot:dss_0:11:0" }), write({ commandId: "cmd_user_1", by: "user" })];
    expect(needsFlushMessages(compaction(), api)).toBe(false);
    expect(needsFlushMessages(handover, [])).toBe(false);
    expect(needsFlushMessages(handover, [write({ commandId: mcp(1, "dss_9") })])).toBe(false);
    expect(needsFlushMessages(handover, [write({ commandId: mcp(1), memoryId: null, scope: "profile" })])).toBe(false);
    expect(needsFlushMessages(handover, [...api, write({ commandId: mcp(1) })])).toBe(true);
    expect(needsFlushMessages({ ...handover, memoryFlush: "cut_short" }, [write({ commandId: mcp(1) })])).toBe(true);
    expect(needsFlushMessages({ ...handover, memoryFlush: "skipped" }, [write({ commandId: mcp(1) })])).toBe(false);
    expect(needsFlushMessages({ ...handover, flushFromOrdinal: null }, [write({ commandId: mcp(1) })])).toBe(false);
  });

  it("分隔线：外部大脑接替，读到旧会话存记忆那一轮的消息后照数", () => {
    const session = dotSession({ id: "dss_1", compactionId: "dcp_1", parentSessionId: "dss_0", seedCount: 1 });
    const writes = [write({ id: "mwr_3", commandId: mcp(3), at: at(7) }), write({ id: "mwr_2", commandId: mcp(2), at: at(6) }), write({ id: "mwr_1", commandId: mcp(1), at: at(2) })];
    const listed = <T,>(items: T[]) => ({ pages: [{ items, nextCursor: null }], pageParams: [null] });
    const render = (messages: DotMessage[] | null) =>
      setup((qc) => {
        qc.setQueryData(qk.dotCompactions("dot_1"), listOf([handover]));
        qc.setQueryData(qk.memoryWrites({ scope: "dot_1" }), listed(writes));
        if (messages) qc.setQueryData(qk.dotMessagesFrom("dot_1", "dss_0", 10), listed(messages));
      })(createElement(CompactionDivider, { dotId: "dot_1", session, seed: [], nonce: null }));
    expect(render([flushBatch, toolResult(12, at(6), mcp(2)), toolResult(14, at(7))])).toContain("新开会话接替（自动）：120k → 30k token，存了 2 条记忆，花费 $0.12");
    // 还没读到旧会话的消息：先按 0 条
    expect(render(null)).toContain("存了 0 条记忆");
  });
});
