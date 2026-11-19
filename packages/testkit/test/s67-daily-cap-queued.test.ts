// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 67（第三轮审查 core-cap-1）：日花费上限挡住排着的信息搜集时，发起的 Dot 也暂停并通知你（m2-spec 3.7）。
// schedule 的 dailyCostCap 不启动今天已经花到上限的 Dot 排着的任务；以前 Dot 自己这一轮花到上限、这一轮没再发请求就结束了，
// 它更早排着的任务拿到名额时被一声不响地挡住：Dot 不暂停、你也收不到通知，任务一直 queued。
// 现在"挡住"和"暂停并通知你"成对：这一轮结束时（还有排着的任务）、名额空出来时、改了设置时、启动对齐之后都查一次。
// 崩溃前没来得及暂停的，重启之后同样收敛到"暂停、通知一次、任务仍排着"。你恢复它时今天仍到上限的，恢复本身不暂停
// （3.7：任务留在 queued），等下一次挡住（名额空出来）时再暂停并通知你。假模型，不联网。
import type { Command, CommandOutcome } from "@opendots/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FauxDotModel, FauxInfoModel, Scenario } from "../src/index.ts";
import { crashRestart, hold, type Hold } from "./helpers/g5-agents-info2.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
const holds: Hold[] = [];
afterEach(async () => {
  for (const h of holds.splice(0)) h.release();
  await s?.close();
  s = null;
});

function held(): Hold {
  const h = hold();
  holds.push(h);
  return h;
}

/** Dot 自己的模型按 token 计价；信息搜集不花钱（这里只看 Dot 自己这一轮的花费）。 */
async function setup(): Promise<{ sc: Scenario; info: FauxInfoModel; p: string; q: string }> {
  const info = new FauxInfoModel();
  s = await Scenario.create({
    model: new FauxDotModel({ cost: { input: 3, output: 15 } }),
    info: { model: info },
    dots: [
      { key: "p", name: "小点", charter: "帮你管项目" },
      { key: "q", name: "小线", charter: "帮你查资料" },
    ],
  });
  await s.info.enable({ sources: [], settings: { maxConcurrent: 1 } });
  return { sc: s, info, p: s.dots.p!, q: s.dots.q! };
}

/** 这个 Dot 今天记下的花费（场景里时钟不跨天）。 */
function spent(sc: Scenario, dotId: string): number {
  return sc.find("dotTurns", { dotId }).reduce((a, t) => a + (t.costUsd ?? 0), 0);
}

const endedTurns = (sc: Scenario, dotId: string) => sc.find("dotTurns", { dotId }).filter((t) => t.endedAt !== null).length;

/**
 * 小线的甲占着唯一的名额（卡着），小点的乙排在后面；小点先跑一轮量一下一次请求的钱 k，上限设成 1.5k；
 * 小点再跑一轮（只发一次请求，发之前还没到上限），这一轮结束时今天花了约 2k，到了上限。
 */
async function spendToCapWhileQueued(sc: Scenario, info: FauxInfoModel, p: string, q: string) {
  await sc.tell("你好", { dotId: p });
  await sc.settle();
  const k = spent(sc, p);
  expect(k).toBeGreaterThan(0);
  expect(sc.model.for(p).requests).toHaveLength(1);

  const holdA = held();
  info.when("问题甲").script(holdA.step);
  info.when("问题乙").submit({ summary: "乙的结论" });
  const a = (await sc.info.start("问题甲：查一下 alpha 包的版本", { dotId: q })).infoTaskId;
  const b = await sc.info.start("问题乙：查一下 gamma 包的版本", { dotId: p });
  await holdA.reached;
  expect(sc.info.task(a).status).toBe("running");
  expect(b.status).toBe("queued");

  const cap = 1.5 * k;
  await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: cap } } } });
  // 改设置时小点还没到上限：不暂停。
  expect(sc.get("dots", p).status).toBe("idle");

  await sc.tell("再说一句", { dotId: p });
  await sc.waitFor("小点第二轮结束", () => endedTurns(sc, p) === 2 && sc.get("dots", p).status !== "running");
  expect(sc.model.for(p).requests).toHaveLength(2);
  expect(spent(sc, p)).toBeGreaterThanOrEqual(cap);
  return { a, b: b.infoTaskId, cap, holdA };
}

/**
 * 甲一直卡着、不能 settle 时（settle 要等它跑完）：等唤醒这类动作都跑完、这个 Dot 不在抽水、总线空了，
 * 再让一轮微任务和宏任务过去（日花费检查在微任务里提交）。
 */
async function quiet(sc: Scenario, dotId: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await sc.app.bus.idle();
    await sc.app.dots.whenIdle(dotId);
    await new Promise<void>((r) => setImmediate(r));
    await sc.app.bus.idle();
    const open = sc.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM effects WHERE effect_type LIKE 'dot.%' AND status IN ('pending', 'running')");
    if (Number(open?.n ?? 0) === 0) return;
    await new Promise<void>((r) => setTimeout(r, 5));
  }
  throw new Error("Dot 的动作一直没跑完");
}

/** 小点变成暂停的次数（按 dot.updated 事件里从别的状态变成 paused 的次数算）。 */
function pauseCount(sc: Scenario, p: string): number {
  let n = 0;
  let paused = false;
  for (const e of sc.events("dot.updated")) {
    const d = e.payload as { id: string; status: string };
    if (d.id !== p) continue;
    if (d.status === "paused" && !paused) n++;
    paused = d.status === "paused";
  }
  return n;
}

/**
 * 小点因日花费暂停了 pauses 次；到上限的通知（budget_reached，m5-spec 6.5）每个周期每种只发一次，所以同一天再暂停也只有一条。
 */
function expectPausedOnce(sc: Scenario, p: string, pauses = 1): void {
  expect(sc.get("dots", p)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  expect(pauseCount(sc, p)).toBe(pauses);
  const notes = sc.find("notifications", { kind: "budget_reached" }).filter((n) => n.dotId === p);
  expect(notes).toHaveLength(1);
  for (const n of notes) {
    expect(n.title).toBe("小点 的花费到了上限");
    expect(n.body).toContain("「小点」今天的花费到了上限");
    expect(n.body).toContain(`已暂停 ${p}`);
  }
}

describe("场景 67：日花费上限挡住排着的信息搜集时，Dot 暂停并通知你", () => {
  it("场景 67：Dot 自己这一轮花到了上限，它更早排着的任务还在等名额：这一轮结束时就暂停、通知你一次；名额空出来时仍被挡住；别的 Dot 照常；重启之后不变", async () => {
    const { sc, info, p, q } = await setup();
    const { a, b, holdA } = await spendToCapWhileQueued(sc, info, p, q);

    // 这一轮结束时（抽水结束）就查了：甲还占着名额，小点已经暂停，你收到一次通知。
    await sc.waitFor("小点这一轮结束时暂停", () => sc.get("dots", p).status === "paused");
    await quiet(sc, p);
    expect(sc.info.task(a).status).toBe("running");
    expect(sc.info.task(b)).toMatchObject({ status: "queued", startedAt: null });
    expectPausedOnce(sc, p);

    // 甲做完、名额空出来：小点的乙被日花费上限挡住，仍排着；不再暂停、不再通知。
    holdA.release("甲的结论：alpha 是 2.0.1");
    await sc.settle();
    expect(sc.info.task(a).status).toBe("completed");
    expect(sc.info.task(b)).toMatchObject({ status: "queued", startedAt: null });
    expect(info.requestsOf(b)).toHaveLength(0);
    expectPausedOnce(sc, p);
    // 暂停之后小点不再发请求。
    expect(sc.model.for(p).requests).toHaveLength(2);

    // 别的 Dot 的照常启动（上限每个 Dot 各算各的）。小线收到结果各跑一轮，自己也可能花到上限、被暂停，那是它自己的事，
    // 下面只数关于小点的通知。
    info.when("问题丙").submit({ summary: "丙的结论" });
    const c = await sc.info.start("问题丙：查一下 delta 包的版本", { dotId: q });
    expect(c.status).toBe("running");
    await sc.settle();
    expect(sc.info.task(c.infoTaskId).status).toBe("completed");
    expect(sc.info.task(b).status).toBe("queued");
    expectPausedOnce(sc, p);

    // 重启：状态不变，不再暂停、不再通知一次，乙仍排着。
    s = await sc.restart();
    const sc2 = s;
    await sc2.settle();
    expect(sc2.info.task(b)).toMatchObject({ status: "queued", startedAt: null });
    expectPausedOnce(sc2, p);
    expect(sc2.model.for(p).requests).toHaveLength(2);
  });

  it("场景 67：崩溃前花到了上限、暂停没来得及提交：重启对齐之后暂停并通知你一次，排着的任务仍不启动", async () => {
    const { sc, info, p, q } = await setup();
    // 崩溃发生在小点的暂停提交之前：这条命令没有落库（和 crashRestart 一样按"模拟崩溃"拒绝）。
    const bus = sc.app.bus;
    const submit = bus.submit.bind(bus);
    bus.submit = async (cmd: Command): Promise<CommandOutcome> => {
      if (cmd.body.type === "dot.pause") return { status: "rejected", commandId: cmd.commandId, code: "internal", message: "模拟崩溃", duplicate: false };
      return submit(cmd);
    };
    const { a, b, holdA } = await spendToCapWhileQueued(sc, info, p, q);
    // 这一轮结束后的检查在微任务里：等它跑完。
    await new Promise<void>((r) => setImmediate(r));
    await sc.app.dots.whenIdle(p);
    // 库里：小点到了上限、空闲，乙排着，没有通知。
    expect(sc.get("dots", p).status).toBe("idle");
    expect(sc.info.task(b).status).toBe("queued");
    expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(0);

    s = await crashRestart(sc, { releases: [() => holdA.release("甲的结论")] });
    const sc2 = s;
    await sc2.settle();
    // 启动对齐：甲转 interrupted，名额空出来，乙被上限挡住；对齐之后查一次，小点暂停并通知你。
    expect(sc2.info.task(a).status).toBe("interrupted");
    expect(sc2.info.task(b)).toMatchObject({ status: "queued", startedAt: null });
    expect(info.requestsOf(b)).toHaveLength(0);
    expectPausedOnce(sc2, p);
    expect(sc2.model.for(p).requests).toHaveLength(2);
  });

  it("场景 67：你恢复它时今天仍到上限：恢复本身不再暂停、乙仍排着（3.7）；名额空出来、乙又被挡住时再暂停并通知你", async () => {
    const { sc, info, p, q } = await setup();
    const { a, b, holdA } = await spendToCapWhileQueued(sc, info, p, q);
    await sc.waitFor("小点这一轮结束时暂停", () => sc.get("dots", p).status === "paused");
    await quiet(sc, p);
    expectPausedOnce(sc, p);

    // 你恢复它：上限没改，今天仍到上限。恢复不当场又暂停，乙留在 queued，小点没有投递、不发请求。
    await sc.run("user", { type: "dot.resume", payload: { dotId: p } });
    await quiet(sc, p);
    expect(sc.get("dots", p)).toMatchObject({ status: "idle", pauseReason: null });
    expect(sc.info.task(b)).toMatchObject({ status: "queued", startedAt: null });
    expect(sc.find("notifications", { kind: "budget_reached" }).filter((n) => n.dotId === p)).toHaveLength(1);
    expect(sc.model.for(p).requests).toHaveLength(2);

    // 甲做完、名额空出来：乙被挡住，"挡住"和"暂停"成对，小点再暂停一次（同一天的到上限通知只有一条，m5-spec 6.5）。
    holdA.release("甲的结论");
    await sc.settle();
    expect(sc.info.task(a).status).toBe("completed");
    expect(sc.info.task(b)).toMatchObject({ status: "queued", startedAt: null });
    expect(info.requestsOf(b)).toHaveLength(0);
    expectPausedOnce(sc, p, 2);
    expect(sc.model.for(p).requests).toHaveLength(2);
  });
});
