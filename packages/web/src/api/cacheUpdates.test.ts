// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { InfiniteData } from "@tanstack/react-query";
import type { Agent, DotMessage, Item, Request, SystemInfo } from "@opendots/contracts";
import { applyCacheOps, matchesFilter, planCacheOps } from "./cacheUpdates.ts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { agent, dotMessage, item, notification, request, stored, workspace } from "../test/fixtures.ts";

function client(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } });
}

function apply(qc: QueryClient, ...events: Parameters<typeof planCacheOps>[0][]) {
  for (const e of events) applyCacheOps(qc, planCacheOps(e));
}

describe("planCacheOps", () => {
  it("快照事件写到列表和单个实体", () => {
    const a = agent();
    // 里程碑 2 之后还会跟着任务单详情、层级视图的更新（见 m2-f-cacheUpdates.test.ts）。
    expect(planCacheOps(stored({ type: "agent.updated", payload: a })).slice(0, 2)).toEqual([
      { op: "list", name: "agents", idField: "id", entity: a },
      { op: "entity", key: ["agent", "ag_1"], entity: a, ifPresent: true },
    ]);
  });

  it("改写历史的事件让全部查询重拉，不显示的事件忽略", () => {
    expect(
      planCacheOps(
        stored({ type: "runtime.reconciled", payload: { startedAt: "x", agents: 0, requests: 0, effects: 0, cleanedProcesses: 0 } }),
      ),
    ).toEqual([{ op: "invalidate", key: null }]);
    // 里程碑 5：密钥的值不显示，只让密钥库那一节（密钥个数、还没换的）重拉
    expect(planCacheOps(stored({ type: "secret.updated", payload: { name: "k", deleted: false, ciphertext: "c", nonce: "n" } }))).toEqual([
      { op: "invalidate", key: ["quotas"] },
      { op: "invalidate", key: ["vault"] },
    ]);
  });
});

describe("applyCacheOps", () => {
  it("按筛选条件放进或移出列表", () => {
    const qc = client();
    qc.setQueryData(qk.agents({ dotId: "dot_1" }), { items: [agent()], nextCursor: null });
    qc.setQueryData(qk.agents({ dotId: "dot_2" }), { items: [], nextCursor: null });
    qc.setQueryData(qk.agents({ status: "running" }), { items: [agent()], nextCursor: null });
    qc.setQueryData(qk.agents({}), { items: [], nextCursor: null });

    apply(qc, stored({ type: "agent.updated", payload: agent({ status: "idle" }) }));

    const get = (f: Parameters<typeof qk.agents>[0]) => qc.getQueryData<ListPage<Agent>>(qk.agents(f))!.items;
    expect(get({ dotId: "dot_1" }).map((a) => a.status)).toEqual(["idle"]);
    expect(get({ dotId: "dot_2" })).toEqual([]);
    expect(get({ status: "running" })).toEqual([]); // 不再是 running，移出
    expect(get({}).map((a) => a.id)).toEqual(["ag_1"]); // 没有筛选，追加
  });

  it("单个实体只在缓存里有时才更新", () => {
    const qc = client();
    apply(qc, stored({ type: "agent.updated", payload: agent({ id: "ag_9" }) }));
    expect(qc.getQueryData(qk.agent("ag_9"))).toBeUndefined();
    qc.setQueryData(qk.agent("ag_1"), agent());
    apply(qc, stored({ type: "agent.updated", payload: agent({ status: "stopped" }) }));
    expect(qc.getQueryData<Agent>(qk.agent("ag_1"))!.status).toBe("stopped");
  });

  it("请求回答后从待处理列表里消失", () => {
    const qc = client();
    qc.setQueryData(qk.requests({ status: "pending" }), { items: [request(), request({ id: "req_2" })] });
    apply(qc, stored({ type: "request.updated", payload: request({ status: "answered" }) }));
    apply(qc, stored({ type: "request.updated", payload: request({ id: "req_3" }) }));
    expect(qc.getQueryData<ListPage<Request>>(qk.requests({ status: "pending" }))!.items.map((r) => r.id)).toEqual(["req_2", "req_3"]);
  });

  it("通知标为已读后从未读列表里消失", () => {
    const qc = client();
    qc.setQueryData(qk.notifications({ status: "unread" }), { items: [notification()] });
    apply(qc, stored({ type: "notification.updated", payload: notification({ status: "read" }) }));
    expect(qc.getQueryData<ListPage<unknown>>(qk.notifications({ status: "unread" }))!.items).toEqual([]);
  });

  it("工作区快照保留读模型里的磁盘占用", () => {
    const qc = client();
    qc.setQueryData(qk.workspaces({}), { items: [{ ...workspace(), diskUsageBytes: 4096 }] });
    apply(qc, stored({ type: "workspace.updated", payload: workspace({ status: "removing" }) }));
    const rows = qc.getQueryData<ListPage<Record<string, unknown>>>(qk.workspaces({}))!.items;
    expect(rows[0]).toMatchObject({ status: "removing", diskUsageBytes: 4096 });
  });

  it("时间线：已有的条目替换，读到末尾时按序号插入新条目", () => {
    const qc = client();
    const key = qk.agentItems("ag_1");
    qc.setQueryData<InfiniteData<ListPage<Item>>>(key, {
      pages: [
        { items: [item({ id: "itm_0", ordinal: 0 }), item({ id: "itm_1", ordinal: 1 })], nextCursor: "1" },
        { items: [item({ id: "itm_3", ordinal: 3 })], nextCursor: null },
      ],
      pageParams: [null, "1"],
    });
    apply(
      qc,
      stored({ type: "item.updated", payload: item({ id: "itm_1", ordinal: 1, status: "completed", exitCode: 0 }) }),
      stored({ type: "item.updated", payload: item({ id: "itm_2", ordinal: 2 }) }),
      stored({ type: "item.updated", payload: item({ id: "itm_4", ordinal: 4 }) }),
      stored({ type: "item.updated", payload: item({ id: "itm_x", agentId: "ag_other" }) }),
    );
    const data = qc.getQueryData<InfiniteData<ListPage<Item>>>(key)!;
    expect(data.pages[0]!.items[1]).toMatchObject({ id: "itm_1", status: "completed", exitCode: 0 });
    expect(data.pages[1]!.items.map((i) => i.id)).toEqual(["itm_2", "itm_3", "itm_4"]);
  });

  it("还没读到末尾时不追加（之后的分页会读到）", () => {
    const qc = client();
    const key = qk.dotMessages("dot_1", "dss_1");
    qc.setQueryData<InfiniteData<ListPage<DotMessage>>>(key, {
      pages: [{ items: [dotMessage({ ordinal: 0 })], nextCursor: "0" }],
      pageParams: [null],
    });
    apply(qc, stored({ type: "dot.message.appended", payload: dotMessage({ ordinal: 5 }) }));
    expect(qc.getQueryData<InfiniteData<ListPage<DotMessage>>>(key)!.pages[0]!.items).toHaveLength(1);
  });

  it("对话：追加新消息、标记不进入上下文，同一序号不重复", () => {
    const qc = client();
    const key = qk.dotMessages("dot_1", "dss_1");
    qc.setQueryData<InfiniteData<ListPage<DotMessage>>>(key, {
      pages: [{ items: [dotMessage({ ordinal: 0 })], nextCursor: null }],
      pageParams: [null],
    });
    const m1 = dotMessage({ ordinal: 1, role: "assistant", message: { role: "assistant", content: [] } });
    apply(
      qc,
      stored({ type: "dot.message.appended", payload: m1 }),
      stored({ type: "dot.message.appended", payload: m1 }),
      stored({ type: "dot.message.excluded", payload: { dotId: "dot_1", sessionId: "dss_1", ordinal: 1, messageId: "dmsg_1" } }),
      stored({ type: "dot.message.appended", payload: dotMessage({ sessionId: "dss_other", ordinal: 9 }) }),
    );
    const items = qc.getQueryData<InfiniteData<ListPage<DotMessage>>>(key)!.pages[0]!.items;
    expect(items.map((m) => [m.ordinal, m.excluded])).toEqual([
      [0, false],
      [1, true],
    ]);
  });

  it("设置直接覆盖；系统状态只改 codex 部分", () => {
    const qc = client();
    const system = { version: "0.1.0", codex: { version: "0.168.0", loggedIn: false, windowsSandbox: null, message: null } };
    qc.setQueryData(qk.system(), system);
    apply(
      qc,
      stored({
        type: "system.updated",
        payload: { codex: { version: "0.169.0", loggedIn: true, models: [], windowsSandbox: null, message: null }, updatedAt: "x" },
      }),
    );
    expect(qc.getQueryData<SystemInfo>(qk.system())).toMatchObject({ version: "0.1.0", codex: { version: "0.169.0", loggedIn: true } });
  });

  it("全部重拉会把查询标为过期", () => {
    const qc = client();
    qc.setQueryData(qk.dots(), { items: [] });
    apply(qc, stored({ type: "leak.purged", payload: { secretNames: [], valueCount: 1, rewrittenEvents: 2, rewrittenFiles: 0 } }));
    expect(qc.getQueryState(qk.dots())!.isInvalidated).toBe(true);
  });
});

describe("matchesFilter", () => {
  it("只比较给了值的字段", () => {
    expect(matchesFilter({ dotId: "a", status: "x" }, { dotId: "a", status: undefined })).toBe(true);
    expect(matchesFilter({ dotId: "a" }, { dotId: "b" })).toBe(false);
  });
});
