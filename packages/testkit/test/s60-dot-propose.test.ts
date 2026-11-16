// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 60（m2-spec 9.2）：dot_propose。建议进收件箱；你按建议创建后请求转 resolved，总 Dot 收到通知；你选不建并写理由，
// 请求转 resolved，总 Dot 收到理由；待处理的建议到 3 条时第 4 条被拒（3.2，D-14）。你的操作都走真实的 HTTP 接口。
import type { Request } from "@opendots/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Scenario } from "../src/index.ts";
import { FAUX_MODEL, allItems, asDot, deliveriesTo, expectRejected, openWeb, requestCount, type Web } from "./helpers/g2-identity-mail.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let sc: Scenario;
let web: Web;
let chief = "";
let be = "";
let proposalId = "";

beforeAll(async () => {
  sc = await Scenario.create({ chief: true, dots: [{ name: "后端", charter: "管后端" }], http: true });
  chief = sc.chiefDotId;
  be = sc.dots["后端"]!;
  web = await openWeb(sc);
});

afterAll(async () => {
  await sc?.close();
});

async function pendingInbox(): Promise<Request[]> {
  return (await web.get<{ items: Request[] }>("/requests?status=pending")).items;
}

/** 总 Dot 收到的某一项（找遍它收到过的批次）。 */
function chiefItems(where: (attrs: Record<string, string>) => boolean) {
  return allItems(sc, chief).filter((i) => where(i.attrs));
}

describe("场景 60：dot_propose", () => {
  it("场景 60：总 Dot 的建议进你的收件箱", async () => {
    const out = await sc.chiefTool<{ requestId: string }>("dot_propose", {
      name: "数据",
      charter: "管数据仓库和报表\n每周出一次报表",
      projectIds: [sc.projectId],
      reason: "报表的活越来越多，后端忙不过来",
    });
    expect(out).toEqual({ requestId: expect.any(String) });
    proposalId = out.requestId;
    // 平台不替你建：Dot 没有多。
    expect(sc.find("dots").map((d) => d.name).sort()).toEqual(["后端", "总管"].sort());

    const inbox = await pendingInbox();
    const r = inbox.find((x) => x.id === proposalId);
    expect(r).toMatchObject({
      kind: "dot_proposal",
      status: "pending",
      dotId: chief,
      responseCapability: "platform",
      title: "总 Dot 建议新建 Dot「数据」",
      body: "报表的活越来越多，后端忙不过来",
      options: [{ id: "decline", label: "不建" }],
      data: { name: "数据", charter: "管数据仓库和报表\n每周出一次报表", projectIds: [sc.projectId], reason: "报表的活越来越多，后端忙不过来" },
    });
  });

  it("场景 60：你按建议创建后，请求转 resolved，总 Dot 收到通知并被唤醒", async () => {
    const chiefBefore = requestCount(sc, chief);
    const res = await web.post("/dots", {
      commandId: "web:s60-create",
      name: "数据",
      charter: "管数据仓库和报表\n每周出一次报表",
      model: FAUX_MODEL,
      projectIds: [sc.projectId],
      proposalRequestId: proposalId,
    });
    expect(res.status).toBe(200);
    const newDot = ((await res.json()) as { result: { dotId: string } }).result.dotId;
    await sc.settle();
    expect(sc.get("dots", newDot)).toMatchObject({ name: "数据", role: "specialist", projectIds: [sc.projectId] });

    // 请求转 resolved，记下照建议建的是哪个 Dot；收件箱里不再有它。
    expect(sc.get("requests", proposalId)).toMatchObject({ status: "resolved", response: { decision: "created", dotId: newDot }, answeredBy: "user", resolvedAt: expect.any(String) });
    expect((await pendingInbox()).map((x) => x.id)).not.toContain(proposalId);

    // 总 Dot 收到一条平台通知（pending，会唤醒它），而且只收到这一条，不再另收名册通知。
    const notes = deliveriesTo(sc, chief, { kind: "platform_notice" }).filter((x) => x.attrs.dot === newDot);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ source: "platform", status: "delivered", attrs: { request: proposalId, dot: newDot } });
    expect(notes[0]!.text).toContain(`用户照你的建议创建了专业 Dot「数据」（${newDot}）。职责第一行：管数据仓库和报表`);
    expect(requestCount(sc, chief)).toBeGreaterThan(chiefBefore);
    const seen = chiefItems((a) => a.request === proposalId);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ source: "platform", kind: "platform_notice" });
    expect(seen[0]!.text).toContain("用户照你的建议创建了专业 Dot「数据」");
    // 别的专业 Dot 只收到 held 的名册通知，不被唤醒。
    expect(deliveriesTo(sc, be, { kind: "platform_notice" }).filter((x) => x.attrs.dot === newDot).map((x) => x.status)).toEqual(["held"]);

    // 同一条建议不能再用一次。
    const again = await web.post("/dots", { commandId: "web:s60-create-again", name: "数据二号", charter: "", model: FAUX_MODEL, projectIds: [], proposalRequestId: proposalId });
    expect(again.status).toBe(409);
  });

  it("场景 60：你选不建并写理由，请求转 resolved，总 Dot 收到你的理由", async () => {
    const out = await sc.chiefTool<{ requestId: string }>("dot_propose", { name: "运维", charter: "管部署", reason: "上线越来越频繁" });
    const reqId = out.requestId;
    expect((await pendingInbox()).map((x) => x.id)).toContain(reqId);
    const chiefBefore = requestCount(sc, chief);

    const res = await web.post(`/requests/${reqId}/respond`, { commandId: "web:s60-decline", optionId: "decline", text: "后端兼着做就行，先不加" });
    expect(res.status).toBe(200);
    await sc.settle();
    expect(sc.get("requests", reqId)).toMatchObject({
      status: "resolved",
      response: { decision: "decline", reason: "后端兼着做就行，先不加" },
      answeredBy: "user",
      resolvedAt: expect.any(String),
    });
    expect((await pendingInbox()).map((x) => x.id)).not.toContain(reqId);
    expect(sc.find("dots", { name: "运维" })).toEqual([]);

    // 理由以你的身份（source=user）投给总 Dot，唤醒它。
    const replies = deliveriesTo(sc, chief, { kind: "user_reply" }).filter((x) => x.attrs.request === reqId);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ source: "user", status: "delivered", text: "你建议新建的 Dot「运维」，用户决定不建。理由：\n后端兼着做就行，先不加" });
    expect(requestCount(sc, chief)).toBeGreaterThan(chiefBefore);
    const seen = chiefItems((a) => a.request === reqId);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ source: "user", kind: "user_reply" });
    expect(seen[0]!.text).toContain("理由：\n后端兼着做就行，先不加");
  });

  it("场景 60：待处理的建议到 3 条时第 4 条被拒；处理掉一条后又能提", async () => {
    expect((await pendingInbox()).filter((x) => x.kind === "dot_proposal")).toEqual([]);
    const ids: string[] = [];
    for (const name of ["测试", "文档", "前端"]) {
      const out = await sc.chiefTool<{ requestId: string }>("dot_propose", { name, charter: `管${name}`, reason: `${name}没人管` });
      ids.push(out.requestId);
    }
    expect((await pendingInbox()).filter((x) => x.kind === "dot_proposal").map((x) => x.id).sort()).toEqual([...ids].sort());

    // 3.2 那张表里别的拒绝条件：名字和现有 Dot 重复、同名已有待处理的建议、项目不存在；专业 Dot 不能提。
    expectRejected(await asDot(sc, chief, { type: "dot.propose", payload: { dotId: chief, name: "后端", charter: "", reason: "再来一个" } }), "conflict", "已经有叫「后端」的 Dot 了");
    expectRejected(await asDot(sc, chief, { type: "dot.propose", payload: { dotId: chief, name: "测试", charter: "", reason: "再提一次" } }), "conflict", "已经有一条待处理的建议");
    expectRejected(await asDot(sc, chief, { type: "dot.propose", payload: { dotId: chief, name: "安全", charter: "", projectIds: ["prj_nope"], reason: "x" } }), "not_found");
    expectRejected(await asDot(sc, be, { type: "dot.propose", payload: { dotId: be, name: "安全", charter: "", reason: "x" } }), "forbidden", "只有总 Dot 能这样做");

    const fourth = await sc.chiefTool<{ text: string }>("dot_propose", { name: "安全", charter: "管安全", reason: "要做安全审查" });
    expect(fourth.text).toContain("待处理的建议已有 3 条，等用户处理后再提");
    await sc.settle();
    expect(sc.find("requests", { kind: "dot_proposal", status: "pending" })).toHaveLength(3);
    expect(sc.find("requests", { kind: "dot_proposal" }).filter((r) => (r.data as { name?: string }).name === "安全")).toEqual([]);

    // 你不写理由地拒掉一条：总 Dot 收到"没有写理由"；之后第 4 条能提了。
    const res = await web.post(`/requests/${ids[1]}/respond`, { commandId: "web:s60-decline-2", optionId: "decline" });
    expect(res.status).toBe(200);
    await sc.settle();
    expect(sc.get("requests", ids[1]!)).toMatchObject({ status: "resolved", response: { decision: "decline", reason: null } });
    expect(deliveriesTo(sc, chief, { kind: "user_reply" }).find((x) => x.attrs.request === ids[1])?.text).toBe("你建议新建的 Dot「文档」，用户决定不建。没有写理由。");
    const retry = await sc.chiefTool<{ requestId: string }>("dot_propose", { name: "安全", charter: "管安全", reason: "要做安全审查" });
    expect(retry).toEqual({ requestId: expect.any(String) });
    expect(sc.find("requests", { kind: "dot_proposal", status: "pending" })).toHaveLength(3);
  });
});
