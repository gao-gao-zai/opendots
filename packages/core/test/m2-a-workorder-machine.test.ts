// SPDX-License-Identifier: GPL-3.0-or-later
// A 块：任务单状态机的表驱动测试（m2-spec 2.4、9.3）——每个转换 × 每种身份 × 每种来源。
// 期望结果在这里照 2.4 的表逐格写出来，不从实现里的函数推，免得实现错了测试跟着错。
import { describe, expect, it } from "vitest";
import type { WorkOrderOrigin, WorkOrderStatus } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { MSG_ACCEPT_FIRST, MSG_ENDED, MSG_USER_ORDER_NO_REJECT, cancelTransitionProblem, updateTransitionProblem } from "../src/handlers/workorder-rules.ts";
import { accept, createOrder, deliveriesOf, openOrder, setupA, update, wo, type A } from "./m2-a-helpers.ts";

const FROM: WorkOrderStatus[] = ["submitted", "working", "input_required", "completed", "partially_completed", "failed", "rejected", "canceled"];
type Target = "working" | "input_required" | "completed" | "partially_completed" | "failed" | "rejected" | null;
const TARGETS: Target[] = [null, "working", "input_required", "completed", "partially_completed", "failed", "rejected"];
const TERMINAL = new Set<WorkOrderStatus>(["completed", "partially_completed", "failed", "rejected", "canceled"]);
const RESULTS = new Set<Target>(["completed", "partially_completed", "failed"]);

/** 每种来源能出现的起点：你交代的单没有 submitted，也到不了 rejected。 */
const REACHABLE: Record<WorkOrderOrigin, WorkOrderStatus[]> = {
  dot: FROM,
  user: ["working", "input_required", "completed", "partially_completed", "failed", "canceled"],
};

type Outcome = "ok" | "invalid_state" | "bad_request";

/** 2.4 的表：办理的专业 Dot 用 work_order.update 从 from 转到 to。 */
function expected(origin: WorkOrderOrigin, from: WorkOrderStatus, to: Target): Outcome {
  if (TERMINAL.has(from)) return "invalid_state"; // 结束后不能再改（M1）
  if (to === "rejected") return origin === "dot" ? "ok" : "bad_request"; // 只对 origin=dot
  if (from === "submitted") return to === "working" ? "ok" : "invalid_state"; // 先接受再干活
  return "ok"; // working、input_required 之间来回，或者交回结果
}

let mutations = 0;
/** 直接把单改到某个起点状态（有些起点只能靠一串命令走到，这里不重走）。 */
function forceStatus(a: A, id: string, status: WorkOrderStatus): void {
  const d = new Draft(a.s.state, { now: a.s.now, newId: (k) => a.s.newId(k) });
  const patch: Record<string, unknown> = { status };
  if (status !== "submitted") patch.acceptedAt = a.s.now;
  if (status === "input_required") patch.inputRequired = "用哪个库？";
  if (TERMINAL.has(status)) Object.assign(patch, { closedAt: a.s.now, result: "旧结果" });
  d.update("workOrders", id, patch);
  a.s.state.apply(d.output(), `cmd:mutate:${++mutations}`, a.s.now);
}

function orderAt(origin: WorkOrderOrigin, from: WorkOrderStatus) {
  const a = setupA();
  const id = origin === "dot" ? createOrder(a.s, a.chief, a.spec) : openOrder(a.s, a.spec);
  if (wo(a.s, id).status !== from) forceStatus(a, id, from);
  return { a, id };
}

/** 每个目标带上它必需的字段，这样被拒绝只可能是因为状态。 */
function payloadFor(to: Target): Record<string, unknown> {
  if (to === null) return { progress: "做到一半" };
  const p: Record<string, unknown> = { status: to };
  if (to === "rejected") p.rejectReason = "不归我管";
  if (to === "input_required") p.inputRequired = "要哪种登录方式？";
  if (RESULTS.has(to)) p.result = "做完了";
  return p;
}

describe("work_order.update：办理的专业 Dot × 起点 × 目标 × 来源", () => {
  const cases: [WorkOrderOrigin, WorkOrderStatus, Target][] = [];
  for (const origin of ["dot", "user"] as const) for (const from of REACHABLE[origin]) for (const to of TARGETS) cases.push([origin, from, to]);

  it.each(cases)("origin=%s：%s → %s", (origin, from, to) => {
    const { a, id } = orderAt(origin, from);
    const before = deliveriesOf(a.s, a.chief).length;
    const r = update(a.s, a.spec, id, payloadFor(to));
    const want = expected(origin, from, to);
    if (want !== "ok") {
      expect(r).toMatchObject({ ok: false, code: want });
      // 拒绝的不改状态，也不给总 Dot 投递。
      expect(wo(a.s, id).status).toBe(from);
      expect(deliveriesOf(a.s, a.chief).length).toBe(before);
      return;
    }
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const next = wo(a.s, id);
    expect(next.status).toBe(to ?? from);
    expect(next.closedAt !== null).toBe(TERMINAL.has(next.status));
    if (from === "submitted" && to === "working") expect(next.acceptedAt).toBe(a.s.now);
    if (to === "rejected") expect(next.rejectReason).toBe("不归我管");
    // 投给下单的总 Dot（3.5 的表）：接受、只更新进度、转回 working 不投；你交代的单一律不投。
    const kinds = deliveriesOf(a.s, a.chief).slice(before).map((x) => x.kind);
    if (origin === "user" || to === null || to === "working") expect(kinds).toEqual([]);
    else if (RESULTS.has(to)) expect(kinds).toEqual(["work_order_result"]);
    else expect(kinds).toEqual(["work_order_update"]);
    // 进入结束状态：通知你 work_order_closed（D-76）。
    const closed = a.s.state.find("notifications", { kind: "work_order_closed" }).filter((n) => n.workOrderId === id);
    expect(closed.length).toBe(TERMINAL.has(next.status) ? 1 : 0);
  });

  it("拒绝的提示词（模型照着改）", () => {
    let x = orderAt("dot", "submitted");
    expect(update(x.a.s, x.a.spec, x.id, { progress: "先看看" })).toMatchObject({ ok: false, code: "invalid_state", message: MSG_ACCEPT_FIRST });
    x = orderAt("user", "working");
    expect(update(x.a.s, x.a.spec, x.id, payloadFor("rejected"))).toMatchObject({ ok: false, message: MSG_USER_ORDER_NO_REJECT });
    x = orderAt("dot", "completed");
    expect(update(x.a.s, x.a.spec, x.id, payloadFor("working"))).toMatchObject({ ok: false, message: MSG_ENDED });
  });

  it("纯规则函数和表一致", () => {
    for (const origin of ["dot", "user"] as const) {
      for (const from of FROM) {
        for (const to of TARGETS) {
          const p = updateTransitionProblem(origin, from, to);
          const want = expected(origin, from, to);
          expect(p?.code ?? "ok", `${origin} ${from} → ${to}`).toBe(want);
        }
        expect(cancelTransitionProblem(from)?.code ?? "ok").toBe(TERMINAL.has(from) ? "invalid_state" : "ok");
      }
    }
  });
});

describe("work_order.update：其他身份一律 forbidden", () => {
  const identities = ["别的专业 Dot", "总 Dot", "冒充办理方"] as const;
  const cases: [(typeof identities)[number], WorkOrderOrigin, WorkOrderStatus][] = [];
  for (const who of identities) for (const origin of ["dot", "user"] as const) for (const from of REACHABLE[origin]) cases.push([who, origin, from]);

  it.each(cases)("%s：origin=%s、%s", (who, origin, from) => {
    const { a, id } = orderAt(origin, from);
    const body = { type: "work_order.update", payload: { dotId: a.spec, workOrderId: id, status: "working" } } as const;
    let r;
    if (who === "别的专业 Dot") r = update(a.s, a.spec2, id, { status: "working" });
    else if (who === "总 Dot") r = update(a.s, a.chief, id, { status: "working" });
    // 用另一个专业 Dot 的会话发命令，载荷里自报是办理方（m2-spec 3.2 callerDot）。
    else r = a.s.try("dot", body, `cmd:dot:${a.s.get("dots", a.spec2).currentSessionId}:0:0`);
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
    expect(wo(a.s, id).status).toBe(from);
  });
});

describe("work_order.cancel：身份 × 起点 × 来源", () => {
  type Who = "你" | "下单的总 Dot" | "办理的专业 Dot" | "Dot 冒充你";
  const whos: Who[] = ["你", "下单的总 Dot", "办理的专业 Dot", "Dot 冒充你"];

  function expectedCancel(who: Who, origin: WorkOrderOrigin, from: WorkOrderStatus): Outcome | "forbidden" {
    if (who === "Dot 冒充你" || who === "办理的专业 Dot") return "forbidden";
    if (who === "下单的总 Dot" && origin !== "dot") return "forbidden"; // 只能取消自己下发的
    return TERMINAL.has(from) ? "invalid_state" : "ok";
  }

  const cases: [Who, WorkOrderOrigin, WorkOrderStatus][] = [];
  for (const who of whos) for (const origin of ["dot", "user"] as const) for (const from of REACHABLE[origin]) cases.push([who, origin, from]);

  it.each(cases)("%s：origin=%s、%s", (who, origin, from) => {
    const { a, id } = orderAt(origin, from);
    const reason = "不做了";
    let r;
    if (who === "你") r = a.s.try("user", { type: "work_order.cancel", payload: { workOrderId: id, reason } });
    else if (who === "下单的总 Dot") r = a.s.try("dot", { type: "work_order.cancel", payload: { workOrderId: id, reason, by: "dot", dotId: a.chief } });
    else if (who === "办理的专业 Dot") r = a.s.try("dot", { type: "work_order.cancel", payload: { workOrderId: id, reason, by: "dot", dotId: a.spec } });
    else r = a.s.try("dot", { type: "work_order.cancel", payload: { workOrderId: id, reason, dotId: a.spec } });
    const want = expectedCancel(who, origin, from);
    if (want !== "ok") {
      expect(r).toMatchObject({ ok: false, code: want });
      expect(wo(a.s, id).status).toBe(from);
      return;
    }
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const next = wo(a.s, id);
    expect(next).toMatchObject({ status: "canceled", canceledBy: who === "你" ? "user" : "dot" });
    expect(next.closedAt).toBe(a.s.now);
  });

  it("总 Dot 取消时要写理由", () => {
    const { a, id } = orderAt("dot", "working");
    expect(a.s.try("dot", { type: "work_order.cancel", payload: { workOrderId: id, by: "dot", dotId: a.chief } })).toMatchObject({ ok: false, code: "bad_request" });
  });
});

describe("accept 的副作用", () => {
  it("接受不给总 Dot 投递；先接受才能派 Agent", () => {
    const a = setupA();
    const id = createOrder(a.s, a.chief, a.spec);
    const spawn = () =>
      a.s.try("dot", { type: "agent.spawn", payload: { dotId: a.spec, workOrderId: id, workspaceId: a.rootWs, title: "t", brief: "b", preset: "read_only" } });
    expect(spawn()).toMatchObject({ ok: false, code: "invalid_state" });
    const before = deliveriesOf(a.s, a.chief).length;
    accept(a.s, a.spec, id);
    expect(deliveriesOf(a.s, a.chief).length).toBe(before);
    expect(spawn().ok).toBe(true);
  });
});
