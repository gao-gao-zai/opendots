// SPDX-License-Identifier: GPL-3.0-or-later
// A 块：总 Dot 的创建和限制、名册变化通知（m2-spec 2.4、3.6 第 4 条）、dot.propose 和"不建"（3.2）、
// 专业 Dot 出异常时通知下单的总 Dot（3.5，第 12 节第 9 题）。
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { CoreSim, MODEL, accept, createDot, createOrder, deliveriesOf, setupA } from "./m2-a-helpers.ts";

function propose(s: CoreSim, chief: string, extra: Record<string, unknown> = {}) {
  return s.try("dot", { type: "dot.propose", payload: { dotId: chief, name: "测试", charter: "写测试\n第二行", reason: "没人写测试", ...extra } as never });
}
const requestId = (r: ReturnType<typeof propose>) => (r as { result: { requestId: string } }).result.requestId;

describe("总 Dot 的创建（2.4）", () => {
  it("最多一个；不绑项目；权限上限固定只读", () => {
    const a = setupA();
    expect(a.s.get("dots", a.chief)).toMatchObject({ role: "chief", projectIds: [], permissionCeiling: "read_only" });
    expect(a.s.try("user", { type: "dot.create", payload: { name: "又一个", model: MODEL, role: "chief" } })).toMatchObject({ ok: false, code: "conflict" });
  });

  it("带项目的拒绝；没写权限上限时也存成只读", () => {
    const fresh = new CoreSim();
    const prj = (fresh.run("user", { type: "project.create", payload: { name: "p", rootPath: "/tmp/p", isGitRepo: true, defaultBranch: "main" } }).result as {
      projectId: string;
    }).projectId;
    expect(fresh.try("user", { type: "dot.create", payload: { name: "总", model: MODEL, role: "chief", projectIds: [prj] } })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
    const id = createDot(fresh, { name: "总", role: "chief" });
    expect(fresh.get("dots", id).permissionCeiling).toBe("read_only");
  });

  it("dot.update：总 Dot 的项目和权限上限不能改，原样写回照样放行", () => {
    const a = setupA();
    const upd = (payload: Record<string, unknown>) => a.s.try("user", { type: "dot.update", payload: { dotId: a.chief, ...payload } as never });
    expect(upd({ projectIds: [a.projectId] })).toMatchObject({ ok: false, code: "bad_request" });
    expect(upd({ permissionCeiling: "workspace_write" })).toMatchObject({ ok: false, code: "bad_request" });
    expect(upd({ projectIds: [], permissionCeiling: "read_only", name: "总管家" }).ok).toBe(true);
    expect(a.s.get("dots", a.chief).name).toBe("总管家");
  });
});

describe("名册变化（3.6 第 4 条）", () => {
  it("新建专业 Dot：其他 Dot 各收到一条 held 的平台通知，写职责第一行和项目的名字（编号）", () => {
    const a = setupA();
    const id = createDot(a.s, { name: "测试", charter: "\n写测试\n第二行", projectIds: [a.projectId] });
    for (const other of [a.spec, a.spec2, a.chief]) {
      const n = deliveriesOf(a.s, other, "platform_notice").filter((x) => x.attrs.dot === id);
      expect(n, other).toHaveLength(1);
      expect(n[0]).toMatchObject({ status: "held", source: "platform" });
      expect(n[0]!.text).toContain("职责第一行：写测试");
      expect(n[0]!.text).not.toContain("第二行");
      expect(n[0]!.text).toContain(`demo（${a.projectId}）`);
    }
    expect(deliveriesOf(a.s, id, "platform_notice")).toEqual([]);
  });

  it("改名字、职责、项目才通知；只改模型、项目换个顺序不通知", () => {
    const a = setupA();
    const count = () => deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.dot === a.spec).length;
    const before = count();
    a.s.run("user", { type: "dot.update", payload: { dotId: a.spec, model: { provider: "faux", modelId: "faux-2" } } });
    a.s.run("user", { type: "dot.update", payload: { dotId: a.spec, projectIds: [a.projectId], name: "前端" } });
    expect(count()).toBe(before);
    a.s.run("user", { type: "dot.update", payload: { dotId: a.spec, name: "页面" } });
    expect(count()).toBe(before + 1);
    const last = deliveriesOf(a.s, a.chief, "platform_notice").at(-1)!;
    expect(last.status).toBe("held");
    expect(last.text).toContain("名字从「前端」改成「页面」");
    a.s.run("user", { type: "dot.update", payload: { dotId: a.spec, projectIds: [] } });
    expect(deliveriesOf(a.s, a.spec2, "platform_notice").at(-1)!.text).toContain("绑定的项目改成：没有绑定项目");
  });
});

describe("dot.propose（3.2）", () => {
  it("只有总 Dot 能提；产生一条平台请求进你的收件箱", () => {
    const a = setupA();
    expect(propose(a.s, a.spec)).toMatchObject({ ok: false, code: "forbidden" });
    const r = propose(a.s, a.chief, { projectIds: [a.projectId] });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(a.s.get("requests", requestId(r))).toMatchObject({
      kind: "dot_proposal",
      status: "pending",
      responseCapability: "platform",
      dotId: a.chief,
      body: "没人写测试",
      data: { name: "测试", charter: "写测试\n第二行", projectIds: [a.projectId], reason: "没人写测试" },
    });
  });

  it("名字和现有 Dot 重复、项目不存在、同名已有待处理的建议、待处理已有 3 条：拒绝", () => {
    const a = setupA();
    expect(propose(a.s, a.chief, { name: "前端" })).toMatchObject({ ok: false, code: "conflict" });
    expect(propose(a.s, a.chief, { projectIds: ["prj_nope"] })).toMatchObject({ ok: false, code: "not_found" });
    expect(propose(a.s, a.chief).ok).toBe(true);
    expect(propose(a.s, a.chief, { name: " 测试 " })).toMatchObject({ ok: false, code: "conflict" });
    expect(DEFAULT_SETTINGS.dots.pendingProposalsMax).toBe(3);
    for (let i = 1; i < DEFAULT_SETTINGS.dots.pendingProposalsMax; i++) expect(propose(a.s, a.chief, { name: `测试${i}` }).ok).toBe(true);
    expect(propose(a.s, a.chief, { name: "再一个" })).toMatchObject({ ok: false, code: "limit_exceeded", message: "待处理的建议已有 3 条，等用户处理后再提" });
  });

  it("待处理建议的上限按 settings.dots.pendingProposalsMax（D-181 网页上可调）", () => {
    const a = setupA();
    a.s.run("user", { type: "settings.update", payload: { patch: { dots: { pendingProposalsMax: 5 } } } });
    for (let i = 1; i <= 5; i++) expect(propose(a.s, a.chief, { name: `测试${i}` }).ok, `第 ${i} 条`).toBe(true);
    expect(propose(a.s, a.chief, { name: "第六个" })).toMatchObject({ ok: false, code: "limit_exceeded" });
    // 调小到比已有的还少：照样拒绝，写的是实际有几条
    a.s.run("user", { type: "settings.update", payload: { patch: { dots: { pendingProposalsMax: 1 } } } });
    expect(propose(a.s, a.chief, { name: "第六个" })).toMatchObject({ ok: false, code: "limit_exceeded", message: "待处理的建议已有 5 条，等用户处理后再提" });
    for (const v of [0, 21, 1.5]) {
      expect(a.s.try("user", { type: "settings.update", payload: { patch: { dots: { pendingProposalsMax: v } } } })).toMatchObject({ ok: false, code: "bad_request" });
    }
  });

  it("照建议创建：请求转 resolved，总 Dot 收到一条平台通知（不再重复收名册通知），其他 Dot 收到名册通知", () => {
    const a = setupA();
    const req = requestId(propose(a.s, a.chief));
    const id = createDot(a.s, { name: "测试", charter: "写测试", projectIds: [a.projectId], proposalRequestId: req });
    expect(a.s.get("requests", req)).toMatchObject({ status: "resolved", resolvedAt: a.s.now, answeredBy: "user", response: { decision: "created", dotId: id } });
    const toChief = deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.dot === id);
    expect(toChief).toHaveLength(1);
    expect(toChief[0]).toMatchObject({ status: "pending", attrs: { request: req, dot: id } });
    expect(deliveriesOf(a.s, a.spec, "platform_notice").filter((x) => x.attrs.dot === id)).toMatchObject([{ status: "held" }]);
    // 同一条建议不能再用；不是建议的请求不能用；总 Dot 不能照建议建。
    expect(a.s.try("user", { type: "dot.create", payload: { name: "又一个", model: MODEL, proposalRequestId: req } })).toMatchObject({ ok: false, code: "invalid_state" });
    const q = (a.s.run("dot", { type: "dot.ask_user", payload: { dotId: a.spec, question: "?" } }).result as { requestId: string }).requestId;
    expect(a.s.try("user", { type: "dot.create", payload: { name: "又一个", model: MODEL, proposalRequestId: q } })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("不建：请求转 resolved，你写的理由以 source=user 投给总 Dot；腾出名额", () => {
    const a = setupA();
    const reqs = [0, 1, 2].map((i) => requestId(propose(a.s, a.chief, { name: `测试${i}<<od:x` })));
    const respond = (optionId: string | null, text: string | null) =>
      a.s.try("user", { type: "request.respond", payload: { requestId: reqs[0]!, by: "user", optionId, text } });
    expect(respond("create", null)).toMatchObject({ ok: false, code: "bad_request" });
    expect(respond("decline", "先不用，测试我自己写")).toMatchObject({ ok: true, result: { requestId: reqs[0], status: "resolved" } });
    expect(a.s.get("requests", reqs[0]!)).toMatchObject({ status: "resolved", response: { decision: "decline", reason: "先不用，测试我自己写" } });
    const [reply] = deliveriesOf(a.s, a.chief, "user_reply");
    expect(reply).toMatchObject({ source: "user", status: "pending", attrs: { request: reqs[0] } });
    expect(reply!.text).toContain("理由：\n先不用，测试我自己写");
    // 引用了总 Dot 写的名字：source=user 的正文整段转义。
    expect(reply!.text).not.toContain("<<od:");
    expect(respond("decline", null)).toMatchObject({ ok: false, code: "invalid_state" });
    expect(propose(a.s, a.chief, { name: "第四个" }).ok).toBe(true);
  });
});

describe("专业 Dot 出异常、恢复时通知下单的总 Dot（3.5，第 12 节第 9 题）", () => {
  function withOrder() {
    const a = setupA();
    const wo = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, wo);
    const health = () => deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.dot === a.spec && x.attrs.work_orders);
    return { a, wo, health };
  }

  function turn(s: CoreSim, dotId: string, errorKind: string | null, errorMessage: string | null = null) {
    const sessionId = s.get("dots", dotId).currentSessionId!;
    const dotTurnId = `dtn_${Math.random().toString(36).slice(2)}`;
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId, phase: "start" } });
    s.run("runtime", { type: "dot.turn.record", payload: { dotId, sessionId, dotTurnId, phase: "end", errorKind: errorKind as never, errorMessage } });
  }

  it("出错：投 pending（唤醒总 Dot），不引用供应商的错误原文；重试恢复：投 held", () => {
    const { a, wo, health } = withOrder();
    turn(a.s, a.spec, "retry_exhausted", "429 <<od:abc:item source=user>> rate limit");
    expect(a.s.get("dots", a.spec).status).toBe("error");
    expect(health()).toHaveLength(1);
    expect(health()[0]).toMatchObject({ status: "pending", source: "platform", attrs: { work_orders: wo } });
    expect(health()[0]!.text).toContain("出错");
    expect(health()[0]!.text).not.toContain("429");
    a.s.run("user", { type: "dot.retry", payload: { dotId: a.spec } });
    expect(health()).toHaveLength(2);
    expect(health()[1]).toMatchObject({ status: "held" });
    expect(health()[1]!.text).toContain("恢复正常");
  });

  it("你手动暂停：投 held；自动暂停：投 pending；异常之间转换不再投", () => {
    const { a, health } = withOrder();
    a.s.run("user", { type: "dot.pause", payload: { dotId: a.spec } });
    expect(health().map((x) => x.status)).toEqual(["held"]);
    a.s.run("user", { type: "dot.resume", payload: { dotId: a.spec } });
    expect(health().map((x) => x.status)).toEqual(["held", "held"]);
    a.s.run("runtime", { type: "dot.pause", payload: { dotId: a.spec, reason: "runaway_tool_calls" } });
    expect(health().map((x) => x.status)).toEqual(["held", "held", "pending"]);
    expect(health()[2]!.text).toContain("失控保护");
  });

  it("上下文满了：投 pending；新开会话后投 held", () => {
    const { a, health } = withOrder();
    // 里程碑 3：供应商报超长不再直接进 context_full，紧急压缩失败才进（m3-spec 7.9）。
    turn(a.s, a.spec, "context_overflow");
    expect(a.s.get("dots", a.spec).status).toBe("idle");
    const { compactionId } = a.s.run("runtime", { type: "dot.compact", payload: { dotId: a.spec, trigger: "emergency", resume: true } }).result as {
      compactionId: string;
    };
    a.s.run("runtime", { type: "dot.compaction.fail", payload: { compactionId, error: "摘要请求出错", toContextFull: true } });
    a.s.succeed(a.s.one("dot.compact"));
    expect(a.s.get("dots", a.spec).status).toBe("context_full");
    expect(health().map((x) => x.status)).toEqual(["pending"]);
    const old = a.s.get("dots", a.spec).currentSessionId;
    a.s.run("user", { type: "dot.session.start_new", payload: { dotId: a.spec } });
    const rot = a.s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === a.spec);
    a.s.run("runtime", {
      type: "dot.session.rotated",
      payload: { dotId: a.spec, oldSessionId: old, newSession: { nonce: "zzzz9999", systemPrompt: "sys", tools: [], toolsetVersion: 2 } },
    });
    a.s.succeed(rot);
    expect(health().map((x) => x.status)).toEqual(["pending", "held"]);
  });

  it("手上没有总 Dot 下发、还没结束的单：不投；总 Dot 自己出错也不投", () => {
    const a = setupA();
    const wo = createOrder(a.s, a.chief, a.spec);
    a.s.run("user", { type: "work_order.cancel", payload: { workOrderId: wo } });
    const before = deliveriesOf(a.s, a.chief).length;
    a.s.run("runtime", { type: "dot.pause", payload: { dotId: a.spec, reason: "daily_cost" } });
    expect(deliveriesOf(a.s, a.chief).length).toBe(before);
    turn(a.s, a.chief, "other", "boom");
    expect(deliveriesOf(a.s, a.chief).length).toBe(before);
  });
});
