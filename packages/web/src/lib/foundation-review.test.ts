// SPDX-License-Identifier: GPL-3.0-or-later
// 界面重做的检查意见：导航里 Dot 的状态点按它名下的事算；时间统一写成"今天 09:57""11月16日 20:40"，不写秒。
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { qk } from "../api/keys.ts";
import { ServicesContext } from "../api/services.ts";
import type { Services } from "../api/services.ts";
import { DotStateBadge } from "../components/DotState.tsx";
import { agent, dot, request } from "../test/fixtures.ts";
import { formatTime } from "./format.ts";
import { dotDisplayKind } from "./status.ts";

describe("Dot 在导航里的状态点（dotDisplayKind）", () => {
  const dot = { id: "dot_1", status: "idle", pauseReason: null };
  const mine = { dotId: "dot_1" };
  const other = { dotId: "dot_2" };

  it("空闲的 Dot 名下有 Agent 在跑是绿，别的 Dot 的不算", () => {
    expect(dotDisplayKind(dot, [{ ...mine, status: "running" }], [])).toBe("run");
    expect(dotDisplayKind(dot, [{ ...other, status: "running" }], [])).toBe("idle");
    expect(dotDisplayKind(dot, [{ ...mine, status: "completed" }], [])).toBe("idle");
    expect(dotDisplayKind({ ...dot, status: "running" }, [], [])).toBe("run");
  });

  it("有等你回复的请求归在它名下是琥珀，比运行中优先", () => {
    expect(dotDisplayKind(dot, [{ ...mine, status: "running" }], [mine])).toBe("wait");
    expect(dotDisplayKind(dot, [], [other])).toBe("idle");
    expect(dotDisplayKind({ ...dot, status: "paused", pauseReason: "user" }, [], [])).toBe("wait");
    expect(dotDisplayKind({ ...dot, status: "context_full" }, [], [])).toBe("wait");
  });

  it("出错、被失控保护停下是红，比等你优先", () => {
    expect(dotDisplayKind({ ...dot, status: "error" }, [], [mine])).toBe("err");
    expect(dotDisplayKind({ ...dot, status: "paused", pauseReason: "daily_cost" }, [], [mine])).toBe("err");
  });
});

describe("时间的写法（formatTime）", () => {
  const now = new Date(2026, 10, 18, 10, 5);
  it("今天、昨天、别的日子，只到分钟", () => {
    expect(formatTime(new Date(2026, 10, 18, 9, 57, 30).toISOString(), now)).toBe("今天 09:57");
    expect(formatTime(new Date(2026, 10, 17, 22, 0).toISOString(), now)).toBe("昨天 22:00");
    expect(formatTime(new Date(2026, 10, 16, 20, 40).toISOString(), now)).toBe("11月16日 20:40");
    expect(formatTime(new Date(2025, 0, 2, 8, 3).toISOString(), now)).toBe("2025年1月2日 08:03");
    expect(formatTime(null, now)).toBe("—");
  });
});

describe("DotStateBadge：顶栏、层级图、设置里的 Dot 状态", () => {
  function render(el: ReactElement, fill: (qc: QueryClient) => void): string {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    qc.setQueryData(qk.dots(), { items: [], nextCursor: null });
    qc.setQueryData(qk.agents({}), { items: [], nextCursor: null });
    qc.setQueryData(qk.requests({ status: "pending" }), { items: [], nextCursor: null });
    fill(qc);
    const never = () => new Promise<never>(() => {});
    const services = { api: { url: (p: string) => p, get: never, getText: never, post: never, command: never }, live: { isLive: () => true }, queryClient: qc } as unknown as Services;
    return renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, el)));
  }

  it("Dot 本身空闲、名下有审批等你：琥珀点 + 等你，悬停写几件事", () => {
    const out = render(createElement(DotStateBadge, { dot: dot({ id: "dot_1", status: "idle" }) }), (qc) => {
      qc.setQueryData(qk.agents({}), { items: [agent({ dotId: "dot_1", status: "running" })], nextCursor: null });
      qc.setQueryData(qk.requests({ status: "pending" }), { items: [request({ dotId: "dot_1" })], nextCursor: null });
    });
    expect(out).toContain("st-wait");
    expect(out).toContain(">等你<");
    expect(out).toContain("1 件事等你回复");
    expect(out).toContain("1 个 Agent 运行中");
  });

  it("名下只有 Agent 在跑：绿点 + 运行中；暂停的照旧写已暂停", () => {
    const running = render(createElement(DotStateBadge, { dot: dot({ id: "dot_1", status: "idle" }) }), (qc) =>
      qc.setQueryData(qk.agents({}), { items: [agent({ dotId: "dot_1", status: "running" })], nextCursor: null }),
    );
    expect(running).toContain("st-run");
    expect(running).toContain(">任务进行中<");
    const paused = render(createElement(DotStateBadge, { dot: dot({ id: "dot_1", status: "paused", pauseReason: "daily_cost" }) }), () => {});
    expect(paused).toContain("st-err");
    expect(paused).toContain(">已暂停<");
  });
});
