// SPDX-License-Identifier: GPL-3.0-or-later
// 测试外壳自己的测试（m2-spec 9.1 里关于 Dot 的几条）：按 Dot 分的脚本队列、认不出时落到共用队列、
// Scenario 的 dots、chief 选项、tell / dotTool 指定 Dot、总 Dot 下单给专业 Dot、advanceBy 按步推进。不是场景测试，不调用任何真实模型。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { normalizeContext, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import type { Scheduler } from "@opendots/server";
import { roleLine } from "@opendots/server";
import { afterEach, describe, expect, it } from "vitest";
import { FauxDotModel, ManualClock, Scenario, ScenarioError, envelopeItems, fauxAssistantMessage, requestDotId, textOf } from "../src/index.ts";

// ---------- 直接调 FauxDotModel ----------

const A = "dot_aaaa";
const B = "dot_bbbb";
const CHIEF = "dot_cccc";

/** 照 DotRuntime 的样子拼一个请求：系统提示词开头是"你的角色"那一节，后面带名册（里面也有别的 Dot 的编号）。 */
function promptFor(dot: { id: string; name: string; role: "chief" | "specialist" }, others: string[] = []): string {
  const roster = others.map((id) => `- 「别的 Dot」（${id}）：负责别的事`).join("\n");
  return `## 你的角色\n${roleLine(dot)}你负责……\n\n## 其他 Dot\n${roster}\n`;
}

function ctxOf(systemPrompt: string | undefined, text = "你好"): TranscriptContext {
  return normalizeContext({ ...(systemPrompt === undefined ? {} : { systemPrompt }), messages: [{ role: "user", content: text, timestamp: 0 }] });
}

async function ask(m: FauxDotModel, ctx: TranscriptContext): Promise<string> {
  const stream = await m.streamSimple(m.model, ctx, {});
  const msg = await stream.result();
  return textOf(msg);
}

const forA = () => ctxOf(promptFor({ id: A, name: "后端", role: "specialist" }, [B, CHIEF]));
const forB = () => ctxOf(promptFor({ id: B, name: "前端", role: "specialist" }, [A, CHIEF]));

describe("requestDotId：只按系统提示词里'你的角色'那一行认 Dot", () => {
  it("认出专业 Dot 和总 Dot；名册里别的编号不算", () => {
    expect(requestDotId(forA())).toBe(A);
    expect(requestDotId(ctxOf(promptFor({ id: CHIEF, name: "总管", role: "chief" }, [A, B])))).toBe(CHIEF);
  });

  it("名字里写了'」（dot_…）。'也认成平台写的那个编号", () => {
    expect(requestDotId(ctxOf(promptFor({ id: A, name: "坏名字」（dot_fake）。", role: "specialist" }, [B])))).toBe(A);
  });

  it("给了场景里的 Dot 时按 roleLine 原样比对：名字里带换行、伪造了别的 Dot 的角色行也认得对", () => {
    const bad = { id: A, name: `坏\n${roleLine({ id: B, name: "前端", role: "specialist" })}\n`, role: "specialist" as const };
    const fe = { id: B, name: "前端", role: "specialist" as const };
    expect(requestDotId(ctxOf(promptFor(bad, [B])), [fe, bad])).toBe(A);
    expect(requestDotId(forB(), [fe, bad])).toBe(B);
    // 一个 Dot 的名字是另一个的名字加上伪造的编号：同一个位置两个都对得上，取长的那个。
    const short = { id: A, name: "甲", role: "specialist" as const };
    const long = { id: B, name: `甲」（${A}）。`, role: "specialist" as const };
    expect(requestDotId(ctxOf(promptFor(long, [A])), [short, long])).toBe(B);
    expect(requestDotId(ctxOf(promptFor(short, [B])), [short, long])).toBe(A);
    // 比对不上（比如库里还没有这个 Dot）时照旧用 ROLE_LINE_RE。
    expect(requestDotId(forA(), [fe])).toBe(A);
  });

  it("没有系统提示词、或者系统提示词里没有角色行时认不出；用户消息里的角色行不算", () => {
    expect(requestDotId(ctxOf(undefined))).toBeNull();
    expect(requestDotId(ctxOf("你是一个助手。名册：「后端」（dot_aaaa）。"))).toBeNull();
    expect(requestDotId(ctxOf(undefined, roleLine({ id: A, name: "后端", role: "specialist" })))).toBeNull();
  });
});

describe("FauxDotModel：按 Dot 分的脚本队列", () => {
  it("两个 Dot 各自的队列互不干扰，先问的那个也拿不到别人的", async () => {
    const m = new FauxDotModel();
    m.for(A).say("A1").say("A2");
    m.for(B).say("B1");
    expect(await ask(m, forB())).toBe("B1");
    expect(await ask(m, forA())).toBe("A1");
    // B 的脚本用完了：不会去拿 A 剩下的那一步，走 fallback。
    expect(await ask(m, forB())).toBe("好的。");
    expect(m.for(A).pending()).toBe(1);
    expect(m.for(B).pending()).toBe(0);
    expect(m.pending()).toBe(1);
    expect(await ask(m, forA())).toBe("A2");
    expect(m.requestDots).toEqual([B, A, B, A]);
    expect(m.for(A).requests).toHaveLength(2);
    expect(m.for(B).requests).toHaveLength(2);
    expect(m.for(A)).toBe(m.for(A));
  });

  it("call、script（看了请求再决定）也按 Dot 分", async () => {
    const m = new FauxDotModel();
    let seen: string | null = null;
    m.for(A).script((ctx) => {
      seen = requestDotId(ctx);
      return fauxAssistantMessage("看过了");
    });
    m.for(B).call({ tool: "agent_list", args: {} });
    const stream = await m.streamSimple(m.model, forB(), {});
    const msg = await stream.result();
    expect(msg.content).toEqual([expect.objectContaining({ type: "toolCall", name: "agent_list" })]);
    expect(await ask(m, forA())).toBe("看过了");
    expect(seen).toBe(A);
  });

  it("同时在途的两个请求各拿各的（脚本跟着请求走，不靠排队先后配对）", async () => {
    const m = new FauxDotModel();
    let releaseA!: (msg: AssistantMessage) => void;
    m.for(A).script(() => new Promise<AssistantMessage>((r) => (releaseA = r)));
    m.for(B).say("B 先回");
    const pa = ask(m, forA());
    const pb = ask(m, forB());
    expect(await pb).toBe("B 先回");
    releaseA(fauxAssistantMessage("A 后回"));
    expect(await pa).toBe("A 后回");
  });

  it("认不出 Dot 的请求落到共用队列；别的 Dot 的队列不动", async () => {
    const m = new FauxDotModel();
    m.for(A).say("A 的");
    m.say("共用的");
    expect(await ask(m, ctxOf(undefined))).toBe("共用的");
    expect(m.requestDots).toEqual([null]);
    expect(await ask(m, ctxOf("你是一个助手。"))).toBe("好的。");
    expect(m.for(A).pending()).toBe(1);
  });

  it("认出了、但这个 Dot 没有自己的脚本时，照 M1 取共用队列，再没有才走 fallback", async () => {
    const m = new FauxDotModel();
    m.say("共用 1").say("共用 2");
    m.for(A).say("A 自己的");
    expect(await ask(m, forA())).toBe("A 自己的");
    expect(await ask(m, forA())).toBe("共用 1");
    expect(await ask(m, forB())).toBe("共用 2");
    m.fallback = () => fauxAssistantMessage("全局兜底");
    m.for(B).fallback = () => fauxAssistantMessage("B 的兜底");
    expect(await ask(m, forA())).toBe("全局兜底");
    expect(await ask(m, forB())).toBe("B 的兜底");
    expect(m.pending()).toBe(0);
  });

  it("waitRequest 按 Dot 数请求；不带 Dot 的照旧数全部", async () => {
    const m = new FauxDotModel();
    const secondOfA = m.for(A).waitRequest(2);
    const third = m.waitRequest(3);
    await ask(m, forA());
    await ask(m, forB());
    const ctx3 = await Promise.race([third, Promise.resolve(null)]);
    expect(ctx3).toBeNull();
    await ask(m, forA());
    expect(requestDotId(await secondOfA)).toBe(A);
    expect(requestDotId(await third)).toBe(A);
    expect(m.for(B).lastInputText()).toBe("你好");
  });
});

// ---------- Scenario ----------

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 某个 Dot 当前会话里 Dot 自己说的话（按顺序）。 */
function dotReplies(sc: Scenario, dotId: string): string[] {
  const sessionId = sc.get("dots", dotId).currentSessionId;
  if (!sessionId) return [];
  return sc.app.store
    .dotMessages(sessionId, -1, 500)
    .filter((r) => (r.message as { role?: string }).role === "assistant")
    .map((r) => textOf(r.message));
}

describe("Scenario 的 dots 选项、tell 和 dotTool 指定 Dot", () => {
  it("不传 dots 时照旧建一个专业 Dot「小点」，绑定场景的项目", async () => {
    s = await Scenario.create();
    const dot = s.one("dots");
    expect(s.dotId).toBe(dot.id);
    expect(s.dots).toEqual({ 小点: dot.id });
    expect(s.chiefDotId).toBe("");
    expect(dot).toMatchObject({ name: "小点", charter: "帮你管项目", role: "specialist", projectIds: [s.projectId] });
  });

  it("dots 为空数组时只建项目；bare 和 dots 不能一起给", async () => {
    s = await Scenario.create({ dots: [] });
    expect(s.projectId).not.toBe("");
    expect(s.find("dots")).toHaveLength(0);
    expect(s.dotId).toBe("");
    await expect(Scenario.create({ bare: true, dots: [] })).rejects.toThrow(ScenarioError);
    // 复用数据目录时不建 Dot：给了 dots 就报错，不悄悄丢掉（在碰数据目录之前就报，这个路径不会被建出来）。
    await expect(Scenario.create({ dataDir: join(s.root, "never-created", "data"), dots: [{ name: "甲" }] })).rejects.toThrow(/dataDir/);
    expect(existsSync(join(s.root, "never-created"))).toBe(false);
  });

  it("两个同名的 Dot 要用 key 区分，否则建不起来", async () => {
    await expect(Scenario.create({ dots: [{ name: "甲" }, { name: "甲" }] })).rejects.toThrow(/key/);
    s = await Scenario.create({ dots: [{ name: "甲" }, { name: "甲", key: "甲2" }] });
    expect(Object.keys(s.dots)).toEqual(["甲", "甲2"]);
  });

  it("两个专业 Dot：各自的脚本互不干扰，同时被唤醒也各拿各的", async () => {
    s = await Scenario.create({ dots: [{ name: "后端", charter: "管后端" }, { name: "前端", charter: "管前端", permissionCeiling: "read_only" }] });
    const sc = s;
    const be = sc.dots["后端"]!;
    const fe = sc.dots["前端"]!;
    expect(sc.dotId).toBe(be);
    expect(sc.get("dots", fe)).toMatchObject({ role: "specialist", projectIds: [sc.projectId], permissionCeiling: "read_only" });

    sc.model.for(be).say("后端收到");
    sc.model.for(fe).say("前端收到");
    // 先叫前端、再叫后端，不等中间停下来：两个请求同时在途。
    await sc.tell("前端看一下", { dotId: fe });
    await sc.tell("后端看一下");
    await sc.settle();
    expect(dotReplies(sc, be)).toEqual(["后端收到"]);
    expect(dotReplies(sc, fe)).toEqual(["前端收到"]);
    expect(sc.model.for(be).requests).toHaveLength(1);
    expect(sc.model.for(fe).requests).toHaveLength(1);
    expect(sc.model.for(fe).lastInputText()).toContain("前端看一下");
    expect(sc.model.pending()).toBe(0);

    // dotTool 指定 Dot：工具在那个 Dot 身上跑，另一个 Dot 留着的脚本不动。
    sc.model.for(be).say("后端留着的");
    const caps = await sc.dotTool<{ text: string }>("capabilities", {}, { dotId: fe });
    expect(caps.text).toContain("你的权限上限：read_only");
    expect(sc.model.for(be).pending()).toBe(1);
    expect(sc.model.for(fe).pending()).toBe(0);
    await sc.tell("后端说句话");
    await sc.settle();
    expect(dotReplies(sc, be).at(-1)).toBe("后端留着的");
    // 不指定 Dot 时用 sc.dotId（后端）。
    const own = await sc.dotTool<{ text: string }>("capabilities", {});
    expect(own.text).toContain("你的权限上限：workspace_write");
    expect(sc.model.pending()).toBe(0);
  });

  it("M1 的写法（共用队列）在有两个 Dot 时照样能用：谁先请求谁拿", async () => {
    s = await Scenario.create({ dots: [{ name: "后端" }, { name: "前端" }] });
    const sc = s;
    sc.model.say("共用的回复");
    await sc.tell("前端在吗", { dotId: sc.dots["前端"] });
    await sc.settle();
    expect(dotReplies(sc, sc.dots["前端"]!)).toEqual(["共用的回复"]);
    expect(sc.model.pending()).toBe(0);
  });

  it("dotTool 的两步脚本只在这个 Dot 自己的队列里：共用队列里先排着的不会被它的请求拿走", async () => {
    s = await Scenario.create({ dots: [{ name: "后端" }, { name: "前端" }] });
    const sc = s;
    const be = sc.dots["后端"]!;
    const fe = sc.dots["前端"]!;
    // 共用队列里先排一步。dotTool 的脚本要是也排进共用队列，前端的请求会先拿到这一步、调不了工具。
    sc.model.say("共用的回复");
    const caps = await sc.dotTool<{ text: string }>("capabilities", {}, { dotId: fe });
    expect(caps.text).toContain("你的权限上限");
    expect(sc.model.for(fe).pending()).toBe(0);
    expect(sc.model.pending()).toBe(1);
    await sc.tell("后端在吗", { dotId: be });
    await sc.settle();
    expect(dotReplies(sc, be)).toEqual(["共用的回复"]);
    expect(sc.model.pending()).toBe(0);
  });

  it("重启后接着用原来选的 Dot 和 dots", async () => {
    s = await Scenario.create({ dots: [{ name: "后端" }, { name: "前端" }] });
    s.dotId = s.dots["前端"]!;
    const s2 = await s.restart();
    s = s2;
    expect(s2.dotId).toBe(s2.dots["前端"]);
    expect(Object.keys(s2.dots)).toEqual(["后端", "前端"]);
    s2.model.for(s2.dotId).say("重启后前端收到");
    await s2.tell("还在吗");
    await s2.settle();
    expect(dotReplies(s2, s2.dotId)).toContain("重启后前端收到");
  });

  it("总 Dot 和专业 Dot 一起建：总 Dot 不绑项目、权限上限只读，认得出它的请求", async () => {
    s = await Scenario.create({ dots: [{ name: "总管", role: "chief", charter: "统筹" }, { name: "后端" }] });
    const sc = s;
    const chief = sc.dots["总管"]!;
    expect(sc.chiefDotId).toBe(chief);
    expect(sc.dotId).toBe(sc.dots["后端"]);
    expect(sc.get("dots", chief)).toMatchObject({ role: "chief", projectIds: [], permissionCeiling: "read_only" });
    sc.model.for(chief).say("总管收到");
    await sc.tell("总管在吗", { dotId: chief });
    await sc.settle();
    expect(dotReplies(sc, chief)).toEqual(["总管收到"]);
    expect(sc.model.requestDots).toEqual([chief]);
  });

  // 一个场景一条测试：负载高时一条里建好几个场景容易超过默认的 30 秒。
  it("没有总 Dot 时 chiefTool 报错；chief 不能和 bare、dataDir 一起给", async () => {
    await expect(Scenario.create({ bare: true, chief: true })).rejects.toThrow(ScenarioError);
    await expect(Scenario.create({ dataDir: "/nonexistent/opendots-data", chief: true })).rejects.toThrow(ScenarioError);
    s = await Scenario.create();
    await expect(s.chiefTool("work_order_list", {})).rejects.toThrow(/没有总 Dot/);
    expect(s.chiefDotId).toBe("");
  });

  it("chief: true 在前面加一个默认的总 Dot「总管」，sc.dotId 仍是第一个专业 Dot", async () => {
    s = await Scenario.create({ chief: true, dots: [{ name: "后端" }, { name: "前端" }] });
    expect(Object.keys(s.dots)).toEqual(["总管", "后端", "前端"]);
    expect(s.chiefDotId).toBe(s.dots["总管"]);
    expect(s.dotId).toBe(s.dots["后端"]);
    expect(s.get("dots", s.chiefDotId)).toMatchObject({ role: "chief", name: "总管", projectIds: [], permissionCeiling: "read_only" });
  });

  it("chief 给了名字、职责时照着建；不给 dots 时照旧建「小点」", async () => {
    s = await Scenario.create({ chief: { name: "大总管", charter: "管全部" } });
    expect(Object.keys(s.dots)).toEqual(["大总管", "小点"]);
    expect(s.get("dots", s.chiefDotId)).toMatchObject({ role: "chief", charter: "管全部" });
    expect(s.dotId).toBe(s.dots["小点"]);
  });

  it("总 Dot 下单给专业 Dot：任务单记下下单方，专业 Dot 收到 source=dot kind=work_order 的投递", async () => {
    s = await Scenario.create({ chief: true, dots: [{ name: "后端" }] });
    const sc = s;
    const chief = sc.chiefDotId;
    const be = sc.dotId;
    sc.model.for(be).say("收到任务单");
    const wo = await sc.issueWorkOrder({ title: "加登录", description: "给网站加登录", acceptanceCriteria: "能登录、能退出" });
    expect(wo).toMatchObject({ status: "submitted" });
    expect(wo.workOrderId).toMatch(/^wo_/);
    await sc.settle();

    expect(sc.get("workOrders", wo.workOrderId)).toMatchObject({ dotId: be, issuerDotId: chief, origin: "dot", status: "submitted", title: "加登录" });
    // 专业 Dot 被唤醒，看到的是一项 source=dot 的信封，带任务单编号和下单方。
    const items = envelopeItems(sc.model.for(be).lastInputText());
    const item = items.find((i) => i.kind === "work_order");
    expect(item).toMatchObject({ source: "dot", attrs: { work_order: wo.workOrderId, from_dot: chief } });
    expect(item?.text).toContain("加登录");
    expect(item?.text).toContain("能登录、能退出");
    expect(dotReplies(sc, be)).toEqual(["收到任务单"]);
    // 总 Dot 的工具调用只用了它自己的队列，专业 Dot 的请求没有拿到它的脚本。
    expect(sc.model.requestDots.filter((d) => d === chief).length).toBe(2);
    expect(sc.model.pending()).toBe(0);
  });
});

// ---------- advanceBy ----------

/** 包一层看门狗用的定时器：记下每一次 30 秒的定时器在什么时刻触发（看门狗每检查完一次才排下一次）。 */
function countingScheduler(clock: ManualClock, fired: number[]): Scheduler {
  return {
    setTimeout: (fn, ms) =>
      clock.setTimeout(() => {
        if (ms === 30_000) fired.push(clock.peekMs());
        fn();
      }, ms),
    clearTimeout: (h) => clock.clearTimeout(h),
  };
}

describe("advanceBy：按步推进时间，每步之后 settle", () => {
  it("一次 advance 推 15 分钟，看门狗只检查一次；advanceBy 按 30 秒一步检查 30 次", async () => {
    const clock = new ManualClock();
    const fired: number[] = [];
    s = await Scenario.create({ bare: true, clock, app: { watchdog: { scheduler: countingScheduler(clock, fired) } } });
    await s.advance(15 * 60_000);
    expect(fired).toHaveLength(1);

    fired.length = 0;
    await s.advanceBy(15 * 60_000);
    expect(fired).toHaveLength(30);
    // 相邻两次检查隔 30 秒左右（读时间时时钟会自己走 1 毫秒，所以不是正好 30 秒）。
    for (let i = 1; i < fired.length; i++) expect(fired[i]! - fired[i - 1]!).toBeGreaterThanOrEqual(30_000);
  });

  it("最后一步不满一个步长时只推剩下的；可以换步长", async () => {
    const clock = new ManualClock();
    s = await Scenario.create({ bare: true, clock });
    const steps: number[] = [];
    // 一个"跑完一次才排下一次"的定时器，和看门狗一样：一次 advance 里最多触发一次。
    const arm = (every: number) =>
      clock.setTimeout(() => {
        steps.push(clock.peekMs());
        void Promise.resolve().then(() => arm(every));
      }, every);
    arm(10_000);
    const t0 = clock.peekMs();
    await s.advanceBy(70_000, 10_000);
    expect(steps).toHaveLength(7);
    expect(clock.peekMs() - t0).toBeGreaterThanOrEqual(70_000);

    // 默认 30 秒一步：70 秒分成 30、30、10，10 秒的定时器每步只触发一次，共 3 次。
    steps.length = 0;
    const t1 = clock.peekMs();
    await s.advanceBy(70_000);
    expect(steps).toHaveLength(3);
    // 最后一步只推剩下的 10 秒，不是整整一步：一共推了 70 秒（加上读时间走掉的几毫秒），不到 90 秒。
    expect(clock.peekMs() - t1).toBeGreaterThanOrEqual(70_000);
    expect(clock.peekMs() - t1).toBeLessThan(80_000);
  });

  it("真实时钟、步长不大于 0、时长不是有限的数时报错；时长不大于 0 时只 settle", async () => {
    const clock = new ManualClock();
    s = await Scenario.create({ bare: true, clock });
    await expect(s.advanceBy(60_000, 0)).rejects.toThrow(ScenarioError);
    await expect(s.advanceBy(Number.POSITIVE_INFINITY)).rejects.toThrow(/有限/);
    await expect(s.advanceBy(Number.NaN)).rejects.toThrow(/有限/);
    const t0 = clock.peekMs();
    await s.advanceBy(0);
    expect(clock.peekMs() - t0).toBeLessThan(1000);
    await s.close();
    s = await Scenario.create({ bare: true, clock: "real" });
    await expect(s.advanceBy(60_000)).rejects.toThrow(/真实时钟/);
  });
});
