// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 63（m2-spec 9.2）：信息搜集的花费。在跑的信息搜集让 Dot 超过日花费上限时，Dot 暂停并通知你；
// 暂停后它排着的任务不启动（3.7，D-140 第 3 点）。日花费上限是每个 Dot 各算各的。
import { afterEach, describe, expect, it, vi } from "vitest";
import { FauxInfoModel, Scenario } from "../src/index.ts";
import { dotItems, hold, type Hold } from "./helpers/g5-agents-info2.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
/** 卡住的模型步骤：断言失败时也先放开，免得关闭时一直等它们。 */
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

const FETCH = { tool: "fetch_url", args: { url: "http://nowhere.example.test/pkg" } };

describe("场景 63：信息搜集的花费", () => {
  it("场景 63：在跑的信息搜集让空闲的 Dot 超过日花费上限：当场暂停并通知你；排着的任务不启动，别的 Dot 的照常启动；恢复后才启动", async () => {
    const model = new FauxInfoModel({ cost: { input: 3, output: 15 } });
    s = await Scenario.create({
      info: { model },
      dots: [
        { key: "p", name: "小点", charter: "帮你管项目" },
        { key: "q", name: "小线", charter: "帮你查资料" },
      ],
    });
    const sc = s;
    const p = sc.dots.p!;
    const q = sc.dots.q!;
    await sc.info.enable({ sources: [], settings: { maxConcurrent: 1 } });

    // 先在小点上跑完一个只有一次模型请求的任务：量一下一次请求大概多少钱（今天它已经花了这么多）。
    model.when("问题零").submit({ summary: "零号的结论" });
    const k0 = (await sc.info.start("问题零：查一下 alpha 包的版本", { dotId: p })).infoTaskId;
    await sc.settle();
    const k = sc.info.task(k0).usage.costUsd;
    expect(sc.info.task(k0).status).toBe("completed");
    expect(k).toBeGreaterThan(0);
    expect(sc.get("dots", p).status).toBe("idle");

    // 上限：两次请求的钱。小点已经花了一次的。
    const cap = 2 * k;
    await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: cap } } } });

    const holdA = held();
    model.when("问题甲").call(FETCH).call(FETCH).call(FETCH).script(holdA.step);
    model.when("问题乙").submit({ summary: "乙的结论" });
    model.when("问题丙").submit({ summary: "丙的结论" });
    const a = (await sc.info.start("问题甲：查一下 betaa 包的版本", { dotId: p })).infoTaskId;
    const b = await sc.info.start("问题乙：查一下 gamma 包的版本", { dotId: p });
    const c = await sc.info.start("问题丙：查一下 delta 包的版本", { dotId: q });
    expect(sc.info.task(a).status).toBe("running");
    expect(b.status).toBe("queued");
    expect(c.status).toBe("queued");
    const pRequests = sc.model.for(p).requests.length;

    // 甲每次请求都记用量；小点今天的花费到了上限，空闲的小点当场暂停，甲照样在跑。
    await sc.waitFor("小点因日花费暂停", () => sc.get("dots", p).status === "paused");
    await holdA.reached;
    const dot = sc.get("dots", p);
    expect(dot.pauseReason).toBe("daily_cost");
    expect(k + sc.info.task(a).usage.costUsd).toBeGreaterThanOrEqual(cap);
    expect(sc.info.task(a).status).toBe("running");
    const notes = sc.find("notifications", { kind: "budget_reached" });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.dotId).toBe(p);
    // 花费上限的暂停发 budget_reached（m5-spec 6.5）：写明哪个 Dot、今天的上限、已暂停。
    expect(notes[0]!.title).toBe("小点 的花费到了上限");
    expect(notes[0]!.body).toContain("「小点」今天的花费到了上限");
    expect(notes[0]!.body).toContain(`已暂停 ${p}`);

    // 甲做完、名额空出来：小点排着的乙不启动；排在乙后面的、别的 Dot 的丙照常启动。
    holdA.release("甲的结论：betaa 是 1.3.0");
    await sc.settle();
    expect(sc.info.task(a).status).toBe("completed");
    expect(sc.info.task(b.infoTaskId).status).toBe("queued");
    expect(sc.info.task(b.infoTaskId).startedAt).toBeNull();
    expect(model.requestsOf(b.infoTaskId)).toHaveLength(0);
    expect(sc.info.task(c.infoTaskId).status).toBe("completed");
    expect(sc.info.task(c.infoTaskId).startedAt).not.toBeNull();
    // 丙只花了一次请求的钱，小线没到上限。
    expect(sc.info.task(c.infoTaskId).usage.costUsd).toBeLessThan(cap);
    expect(sc.get("dots", q).status).toBe("idle");
    // 甲后来的用量更新不会再暂停、再通知一次；暂停的小点不发模型请求，甲的结果先存着。
    expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(1);
    expect(sc.get("dots", p).status).toBe("paused");
    expect(sc.model.for(p).requests).toHaveLength(pRequests);
    expect(sc.find("deliveries", { dotId: p, kind: "info_result" }).filter((d) => d.attrs.info === a)).toHaveLength(1);

    // 过一阵子也还是不启动。
    await sc.advance(5 * 60_000);
    expect(sc.info.task(b.infoTaskId).status).toBe("queued");
    expect(model.requestsOf(b.infoTaskId)).toHaveLength(0);

    // 你调高上限、恢复小点：乙才启动；小点收到甲和乙的结果。
    await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: cap * 100 } } } });
    await sc.run("user", { type: "dot.resume", payload: { dotId: p } });
    await sc.settle();
    expect(sc.info.task(b.infoTaskId).status).toBe("completed");
    expect(model.requestsOf(b.infoTaskId).length).toBeGreaterThanOrEqual(1);
    expect(sc.get("dots", p).status).toBe("idle");
    const got = dotItems(sc, p).filter((i) => i.kind === "info_result");
    expect(got.map((i) => i.attrs.info)).toEqual(expect.arrayContaining([a, b.infoTaskId]));
  });

  it("场景 63：信息搜集的花费让 Dot 在下一次唤醒时超过上限：发请求之前就暂停，不发这次请求", async () => {
    const model = new FauxInfoModel({ cost: { input: 3, output: 15 } });
    s = await Scenario.create({ info: { model } });
    const sc = s;
    await sc.info.enable({ sources: [] });
    model.when("问题戊").call(FETCH).submit({ summary: "戊的结论" });
    const t = (await sc.info.start("问题戊：查一下 epsilon 包的版本")).infoTaskId;
    await sc.settle();
    const cost = sc.info.task(t).usage.costUsd;
    expect(cost).toBeGreaterThan(0);
    expect(sc.get("dots", sc.dotId).status).toBe("idle");

    // 上限设到已经花了的数以下：它没有排着的信息搜集，设置本身不暂停它（有排着的会当场暂停，第三轮审查 core-cap-1），Dot 下一次要发请求时才发现。
    await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: cost / 2 } } } });
    expect(sc.get("dots", sc.dotId).status).toBe("idle");
    const before = sc.model.for(sc.dotId).requests.length;
    await sc.tell("帮我总结一下");
    await sc.settle();
    expect(sc.get("dots", sc.dotId).status).toBe("paused");
    expect(sc.get("dots", sc.dotId).pauseReason).toBe("daily_cost");
    expect(sc.model.for(sc.dotId).requests).toHaveLength(before);
    expect(sc.one("notifications", { kind: "budget_reached" }).dotId).toBe(sc.dotId);
  });

  it("场景 63：用量超过上限时 Dot 正在跑一轮、这一轮没再发请求就结束了：一结束就暂停并通知你，排着的任务不启动", async () => {
    const model = new FauxInfoModel({ cost: { input: 3, output: 15 } });
    s = await Scenario.create({ info: { model } });
    const sc = s;
    const p = sc.dotId;
    await sc.info.enable({ sources: [], settings: { maxConcurrent: 1 } });
    // 上限极低：信息搜集的第一次请求就超过；Dot 自己的模型不花钱。
    await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: 1e-9 } } } });

    // Dot 正在跑一轮：这一轮唯一的一次模型请求卡着。
    const dotHold = held();
    sc.model.for(p).script(dotHold.step);
    await sc.tell("帮我盯一下");
    await dotHold.reached;
    expect(sc.get("dots", p).status).toBe("running");

    // 甲抓一次网页（这次请求记了用量，超过上限）后卡住；乙排着。
    const holdA = held();
    model.when("问题甲").call(FETCH).script(holdA.step);
    model.when("问题乙").submit({ summary: "乙的结论" });
    const a = (await sc.info.start("问题甲：查一下 betaa 包的版本")).infoTaskId;
    const b = (await sc.info.start("问题乙：查一下 gamma 包的版本")).infoTaskId;
    await holdA.reached;
    await sc.waitFor("甲的用量超过上限", () => sc.info.task(a).usage.costUsd > 1e-9);
    // Dot 在跑，不当场暂停；这一轮的那次请求在超过之前就发出去了。
    expect(sc.get("dots", p).status).toBe("running");

    // 这一轮用一句话结束，没有再发请求：结束之后就暂停，并通知你。
    dotHold.release("好的，我盯着。");
    await sc.waitFor("这一轮结束", () => sc.get("dots", p).status !== "running");
    await sc.waitFor("Dot 因日花费暂停", () => sc.get("dots", p).status === "paused");
    expect(sc.get("dots", p).pauseReason).toBe("daily_cost");
    expect(sc.one("notifications", { kind: "budget_reached" }).dotId).toBe(p);

    // 甲做完、名额空出来：乙不启动。
    holdA.release("甲的结论");
    await sc.settle();
    expect(sc.info.task(a).status).toBe("completed");
    expect(sc.info.task(b).status).toBe("queued");
    expect(model.requestsOf(b)).toHaveLength(0);
    expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(1);
  });
});
