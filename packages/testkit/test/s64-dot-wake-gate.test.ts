// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 64（m2-spec 9.2）：Dot 之间的总闸。两个 Dot 一直互相回消息，收件方一小时收到第 31 条时改成 held、不唤醒，
// 你收到一条 dot_wake_limited；总 Dot 一小时第 21 张单被拒（3.5）。
import { describe, expect, it, afterEach, vi } from "vitest";
import { Scenario, envelopeItems, fauxAssistantMessage, fauxToolCall, lastToolResult, textOf, type DotFallback } from "../src/index.ts";
import { allBatches, allItems, asDot, deliveriesTo, requestCount } from "./helpers/g2-identity-mail.ts";

vi.setConfig({ testTimeout: 120_000 });

const HOUR = 3_600_000;
/** 回复链最多 8 层（m2-spec 3.5）：到了就另起一封，不带 replyToMailId。 */
const MAX_DEPTH = 8;
/** 每个 Dot 最多发这么多封：总闸坏了时来回停不下来，到这里就不再发，测试照样失败，不会一直跑到超时。 */
const SEND_CAP = 40;

let sc: Scenario | null = null;
afterEach(async () => {
  await sc?.close();
  sc = null;
});

/**
 * 一直回消息的 Dot：被一批唤醒时，回这批里最后一封 dot_mail（链到第 8 层就另起一封）；这批里只有你的话时先发一封。
 * 调完工具的那次请求只回"好的。"，这一轮就结束。`state.stop` 为 true 后什么都不发。
 */
function pingPong(s: Scenario, name: string, other: string, state: { stop: boolean; sent: number }): DotFallback {
  return (ctx) => {
    const last = ctx.messages.at(-1) as { role?: string } | undefined;
    if (state.stop || state.sent >= SEND_CAP || !last || (last.role !== "user" && last.role !== "system")) return fauxAssistantMessage("好的。");
    const items = envelopeItems(textOf(last));
    const mail = items.filter((i) => i.kind === "dot_mail").at(-1);
    if (!mail && !items.some((i) => i.kind === "user_message")) return fauxAssistantMessage("好的。");
    const parent = mail ? s.get("dotMails", mail.attrs.mail!) : null;
    state.sent += 1;
    return fauxAssistantMessage(
      fauxToolCall("dot_send", {
        toDotId: other,
        kind: "notice",
        title: `${name}的第 ${state.sent} 条`,
        body: "收到，你看这样行不行？",
        ...(parent && parent.depth < MAX_DEPTH ? { replyToMailId: parent.id } : {}),
      }),
    );
  };
}

describe("场景 64：Dot 之间的总闸", () => {
  it("场景 64：两个专业 Dot 一直互相回消息：收件方一小时收到第 31 条时改成 held、不唤醒，你收到一条 dot_wake_limited", async () => {
    sc = await Scenario.create({
      dots: [
        { name: "后端", charter: "管后端" },
        { name: "前端", charter: "管前端" },
      ],
    });
    const s = sc;
    const a = s.dots["后端"]!;
    const b = s.dots["前端"]!;
    // 同一对的限频调高，让两个 Dot 能一直聊下去，拦住它们的只有总闸（默认 30 条）。默认 20 条时，两个 Dot 单靠消息到不了总闸。
    await s.run("user", { type: "settings.update", payload: { patch: { dots: { mailPerPairPerHour: 100 } } } });
    expect(s.app.store.settings().dots.dotWakesPerHour).toBe(30);
    const sa = { stop: false, sent: 0 };
    const sb = { stop: false, sent: 0 };
    s.model.for(a).fallback = pingPong(s, "后端", b, sa);
    s.model.for(b).fallback = pingPong(s, "前端", a, sb);

    await s.tell("和前端把登录接口的字段对一下", { dotId: a });
    await s.settle();

    // 后端发了 31 封，前端回了 30 封：前端收到第 31 封时总闸关上，它不再被唤醒，来回就停了。
    expect(sa.sent).toBe(31);
    expect(sb.sent).toBe(30);
    const toB = deliveriesTo(s, b, { source: "dot" });
    expect(toB).toHaveLength(31);
    expect(toB.every((x) => x.kind === "dot_mail")).toBe(true);
    expect(toB.slice(0, 30).map((x) => x.status)).toEqual(Array(30).fill("delivered"));
    const held31 = toB[30]!;
    expect(held31.status).toBe("held");
    expect(held31.attrs.mail).toBeDefined();
    // 不唤醒：前端的请求里从没出现过第 31 封；它现在空闲着。
    expect(allItems(s, b).some((i) => i.attrs.mail === held31.attrs.mail)).toBe(false);
    expect(s.get("dots", b).status).toBe("idle");
    // 第 31 封本身是送出去了的（发件方的工具结果是成功），只是不唤醒收件方。
    expect(s.get("dotMails", held31.attrs.mail!)).toMatchObject({ fromDotId: a, toDotId: b, deliveryId: held31.id });
    // 后端只收到 30 封，没到总闸。
    const toA = deliveriesTo(s, a, { source: "dot" });
    expect(toA).toHaveLength(30);
    expect(toA.every((x) => x.status === "delivered")).toBe(true);

    // 你收到一条 dot_wake_limited，说的是前端。
    const notes = s.find("notifications", { kind: "dot_wake_limited" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ dotId: b });
    expect(notes[0]!.body).toContain("Dot 之间可能在来回");
    expect(notes[0]!.body).toContain(`（${b}）过去一小时已经收到 30 条来自其他 Dot 的投递`);

    // 这一小时里再来一封，也是 held；每个 Dot 每小时最多通知一次。
    const bRequests = requestCount(s, b);
    const extra = await asDot(s, a, { type: "dot.mail.send", payload: { dotId: a, toDotId: b, kind: "help", title: "还在吗", body: "等你回复" } });
    expect(extra.status).toBe("accepted");
    await s.settle();
    const toB2 = deliveriesTo(s, b, { source: "dot" });
    expect(toB2).toHaveLength(32);
    expect(toB2[31]!.status).toBe("held");
    expect(requestCount(s, b)).toBe(bRequests);
    expect(s.find("notifications", { kind: "dot_wake_limited" })).toHaveLength(1);

    // 你给前端发话：held 的两封随这一批送进去（3.6 第 5 条）。
    sa.stop = true;
    sb.stop = true;
    await s.tell("先停一下，看看后端最后说了什么", { dotId: b });
    await s.settle();
    const batch = allBatches(s, b).at(-1)!;
    const items = envelopeItems(batch);
    expect(items.filter((i) => i.kind === "dot_mail").map((i) => i.attrs.mail)).toEqual([held31.attrs.mail, toB2[31]!.attrs.mail]);
    expect(items.some((i) => i.source === "user" && i.text.includes("先停一下"))).toBe(true);
    expect(deliveriesTo(s, b, { source: "dot" }).every((x) => x.status === "delivered")).toBe(true);
  });

  it("场景 64：总 Dot 一小时第 21 张单被拒；它给同一个专业 Dot 的第 31 条投递改成 held；过了一小时又能下单，held 的随下一批送到", async () => {
    sc = await Scenario.create({ chief: true, dots: [{ name: "后端", charter: "管后端" }] });
    const s = sc;
    const chief = s.chiefDotId;
    const be = s.dots["后端"]!;
    expect(s.app.store.settings().dots).toMatchObject({ workOrdersPerHour: 20, dotWakesPerHour: 30, mailPerPairPerHour: 20 });

    // 总 Dot 在一批里连下 21 张单（一条调用一步，逐条看工具结果）。
    const results: Record<string, unknown>[] = [];
    const script = s.model.for(chief);
    for (let i = 1; i <= 21; i++) {
      script.script((ctx) => {
        if (i > 1) results.push(lastToolResult(ctx, "work_order_create"));
        return fauxAssistantMessage(fauxToolCall("work_order_create", { toDotId: be, title: `第 ${i} 张单`, description: "", acceptanceCriteria: "做完" }));
      });
    }
    script.script((ctx) => {
      results.push(lastToolResult(ctx, "work_order_create"));
      return fauxAssistantMessage("下完了。");
    });
    await s.tell("把这些活都派给后端", { dotId: chief });
    await s.settle();
    expect(results).toHaveLength(21);
    for (const r of results.slice(0, 20)) expect(r).toEqual({ workOrderId: expect.any(String), status: "submitted" });
    expect(results[20]).toEqual({ text: expect.stringContaining("这一小时已经下了 20 张任务单，先等已下的单有结果再下") });
    expect(s.find("workOrders", { issuerDotId: chief })).toHaveLength(20);
    expect(s.find("workOrders", { title: "第 21 张单" })).toEqual([]);

    // 后端收到 20 条 work_order（source=dot），都唤醒了它。再来 10 封消息，到 30 条。
    expect(deliveriesTo(s, be, { source: "dot", kind: "work_order" })).toHaveLength(20);
    for (let i = 1; i <= 10; i++) script.call({ tool: "dot_send", args: { toDotId: be, kind: "notice", title: `补充说明 ${i}`, body: "" } });
    script.say("说完了。");
    await s.tell("给后端补几句说明", { dotId: chief });
    await s.settle();
    const thirty = deliveriesTo(s, be, { source: "dot" });
    expect(thirty).toHaveLength(30);
    expect(thirty.every((x) => x.status === "delivered")).toBe(true);
    expect(s.find("notifications", { kind: "dot_wake_limited" })).toEqual([]);

    // 第 31 条：发出去了，但 held、不唤醒后端；你收到一条 dot_wake_limited。
    const beRequests = requestCount(s, be);
    const sent = await s.chiefTool<{ mailId: string }>("dot_send", { toDotId: be, kind: "help", title: "第 31 条", body: "这些单先做哪张？" });
    expect(sent).toEqual({ mailId: expect.any(String) });
    const heldDl = s.get("deliveries", s.get("dotMails", sent.mailId).deliveryId);
    expect(heldDl).toMatchObject({ dotId: be, source: "dot", kind: "dot_mail", status: "held" });
    expect(requestCount(s, be)).toBe(beRequests);
    const notes = s.find("notifications", { kind: "dot_wake_limited" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ dotId: be });
    expect(notes[0]!.body).toContain("Dot 之间可能在来回");

    // 过了一小时：又能下单了（返回 submitted），held 的那条随下一批送进后端。
    await s.advance(HOUR + 60_000);
    const order = await s.issueWorkOrder({ title: "第 21 张单", toDotId: be });
    expect(order).toEqual({ workOrderId: expect.any(String), status: "submitted" });
    expect(s.get("deliveries", heldDl.id).status).toBe("delivered");
    const withHeld = allBatches(s, be).find((t) => t.includes(`mail=${sent.mailId}`));
    expect(withHeld).toBeDefined();
    // 它不是单独一批：同一批里至少还有一条让后端醒来的投递。
    expect(envelopeItems(withHeld!).filter((i) => i.attrs.mail !== sent.mailId && i.kind !== "status_update" && i.kind !== "status_board").length).toBeGreaterThan(0);
    expect(deliveriesTo(s, be, { kind: "work_order" }).at(-1)).toMatchObject({ status: "delivered", attrs: { work_order: order.workOrderId } });
    // 这一小时里只有那一条通知。
    expect(s.find("notifications", { kind: "dot_wake_limited" })).toHaveLength(1);
  });
});
