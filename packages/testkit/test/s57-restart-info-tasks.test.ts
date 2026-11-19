// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 57（m2-spec 9.2）：重启时的信息搜集任务。running 的转 interrupted，Dot 收到 info_failed，重启摘要里写着；
// 你停止过的转 stopped，提示里写"你停止了它"；对账之后执行器再来的 cancelled 结果不重复投递；queued 的照常启动；
// 中断任务的花费照样计入日花费（4.8、7.8 第 1 条、3.7）。
// 停止的说法照 m2-impl-notes D 块（core）：Dot 收到的 info_failed 写"用户停止了它"，"你停止了它"只写在给你看的重启摘要里。
import { afterEach, describe, expect, it, vi } from "vitest";
import { FauxInfoModel, Scenario } from "../src/index.ts";
import { crashRestart, dotItems, effectsOf, hold, settledNotes, type Hold } from "./helpers/g5-agents-info2.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
/** 卡住的模型步骤：断言在重启之前就失败时也先放开，免得关闭时一直等它们。 */
const holds: Hold[] = [];
afterEach(async () => {
  for (const h of holds.splice(0)) h.release();
  await s?.close();
  s = null;
});

const Q_RUNNING = "问题甲：查一下 left-pad 最新的版本号";
const Q_STOPPED = "问题丙：查一下 right-pad 的许可证";
const Q_QUEUED = "问题乙：查一下 center-pad 的作者";

interface Prepared {
  sc: Scenario;
  running: string;
  stopped: string;
  queued: string;
  /** 重启前 running 任务记下的花费。 */
  runningCost: number;
}

/**
 * 重启前：同时最多跑 2 个。甲抓了一次网页（这次请求记了用量）后卡在下一次模型请求；丙一开始就卡住，你停止了它，
 * 运行器还没停下来；乙排在后面（queued）。然后平台崩溃重启。
 */
async function prepareAndCrash(): Promise<Prepared> {
  const model = new FauxInfoModel({ cost: { input: 3, output: 15 } });
  s = await Scenario.create({ info: { model } });
  const sc0 = s;
  await sc0.info.enable({ sources: [], settings: { maxConcurrent: 2 } });
  const holdRunning = hold();
  const holdStopped = hold();
  holds.push(holdRunning, holdStopped);
  model.when("问题甲").call({ tool: "fetch_url", args: { url: "http://nowhere.example.test/left-pad" } }).script(holdRunning.step);
  model.when("问题丙").script(holdStopped.step);
  model.when("问题乙").submit({ summary: "center-pad 的作者是某某（重启后才跑的）" });

  const running = (await sc0.info.start(Q_RUNNING)).infoTaskId;
  const stopped = (await sc0.info.start(Q_STOPPED)).infoTaskId;
  const q = await sc0.info.start(Q_QUEUED);
  expect(q.status).toBe("queued");
  await holdRunning.reached;
  await holdStopped.reached;
  await sc0.waitFor("甲的第一次请求记了用量", () => sc0.info.task(running).usage.costUsd > 0);

  await sc0.info.stop(stopped);
  // 停止已经记下，但运行器还卡着、没交回结果：任务还在 running。
  expect(sc0.info.task(stopped).status).toBe("running");
  expect(sc0.info.task(stopped).stopRequestedBy).toBe("user");
  expect(sc0.info.task(running).status).toBe("running");
  expect(sc0.info.task(q.infoTaskId).status).toBe("queued");
  expect(model.requestsOf(q.infoTaskId)).toHaveLength(0);
  const runningCost = sc0.info.task(running).usage.costUsd;

  s = await crashRestart(sc0, { releases: [() => holdRunning.release(), () => holdStopped.release()] });
  return { sc: s, running, stopped, queued: q.infoTaskId, runningCost };
}

function infoFailedOf(sc: Scenario, infoTaskId: string) {
  return sc.deliveries({ kind: "info_failed" }).filter((d) => d.attrs.info === infoTaskId);
}

describe("场景 57：重启时的信息搜集任务", () => {
  it("场景 57：running 的转 interrupted，Dot 收到 info_failed（reason=interrupted），重启摘要里写着", async () => {
    const { sc, running } = await prepareAndCrash();
    await sc.settle();
    const t = sc.info.task(running);
    expect(t.status).toBe("interrupted");
    expect(t.failure?.kind).toBe("interrupted");

    const ds = infoFailedOf(sc, running);
    expect(ds).toHaveLength(1);
    expect(ds[0]!.source).toBe("platform");
    expect(ds[0]!.attrs.reason).toBe("interrupted");
    expect(ds[0]!.text).toContain(`信息搜集任务 ${running}（联网）没有正常结束：平台重启时它还在跑，已经中断，不会自动重跑。要不要重做由你决定。`);
    // 正文还写着已经用掉的量（4.5）：重启前最后一次 info.usage 记下的，花费不为 0。
    const u = t.usage;
    expect(u.modelRequests).toBeGreaterThanOrEqual(1);
    expect(u.costUsd).toBeGreaterThan(0);
    expect(ds[0]!.text).toContain(
      `已经用掉：模型请求 ${u.modelRequests} 次，工具调用 ${u.toolCalls} 次，抓取 ${u.pagesFetched} 页，读入 ${u.charsRead} 字，输入 ${u.inputTokens} token、输出 ${u.outputTokens} token，花费 $${u.costUsd.toFixed(4)}。`,
    );
    // 确实送进了 Dot 的模型请求。
    const seen = dotItems(sc, sc.dotId).filter((i) => i.kind === "info_failed" && i.attrs.info === running);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.source).toBe("platform");
    expect(seen[0]!.attrs.reason).toBe("interrupted");
    expect(seen[0]!.text).toContain("平台重启时它还在跑，已经中断，不会自动重跑");

    const summaries = sc.find("notifications", { kind: "restart_summary" });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.title).toBe("OpenDots 已重启");
    const body = summaries[0]!.body;
    expect(body).toContain("信息搜集：");
    expect(body).toContain(`- 「${Q_RUNNING}」（${running}，小点，联网）：被中断，已告诉 Dot，不会自动重跑`);
    // 第一行的"通知了 N 个 Dot"把只收到 info_failed 的 Dot 也算上，同一个 Dot 只算一次（impl-notes D 块"重启对账"第 3 条）：
    // 这里只有小点，它收到了两条 info_failed（中断的、你停止的），没有别的重启说明。
    // 取消的动作是两个 info.run：它绑在平台进程上（PROCESS_BOUND_EFFECTS，4.8），对账按进程绑定的动作取消、计数。
    expect(body.split("\n")[0]).toMatch(/^清理残留进程 \d+ 个；中断或恢复的 Agent 0 个；过期或转换的请求 0 个；取消的动作 2 个；通知了 1 个 Dot。$/);
    expect(sc.deliveries({ kind: "platform_notice" })).toHaveLength(0);
    // 没有自动重跑：重启后这个任务没有新的模型请求，也没有新的 info.run。
    expect(effectsOf(sc, `info:${running}`).filter((e) => e.type === "info.run")).toHaveLength(1);
    await sc.advance(30 * 60_000);
    expect(sc.info.task(running).status).toBe("interrupted");
    expect(effectsOf(sc, `info:${running}`).filter((e) => e.type === "info.run")).toHaveLength(1);
    // 重启前的两次请求（抓网页、卡住的那次），重启后一次也没有。
    expect(sc.info.model.requestsOf(running)).toHaveLength(2);
  });

  it("场景 57：你停止过、还没停下的转 stopped：重启摘要写\"你停止了它\"，Dot 收到 info_failed（reason=stopped）", async () => {
    const { sc, stopped } = await prepareAndCrash();
    await sc.settle();
    const t = sc.info.task(stopped);
    expect(t.status).toBe("stopped");
    expect(t.stopRequestedBy).toBe("user");

    const body = sc.one("notifications", { kind: "restart_summary" }).body;
    expect(body).toContain(`- 「${Q_STOPPED}」（${stopped}，小点，联网）：你停止了它，平台重启前还没停下，已按停止处理`);

    const ds = infoFailedOf(sc, stopped);
    expect(ds).toHaveLength(1);
    expect(ds[0]!.source).toBe("platform");
    expect(ds[0]!.attrs.reason).toBe("stopped");
    // 给 Dot 的说法照 impl-notes：用户停止了它；不是"中断"，也不问要不要重做。
    expect(ds[0]!.text).toContain(`信息搜集任务 ${stopped}（联网）没有正常结束：用户停止了它。`);
    expect(ds[0]!.text).not.toContain("中断");
    expect(ds[0]!.text).not.toContain("要不要重做");
    const seen = dotItems(sc, sc.dotId).filter((i) => i.kind === "info_failed" && i.attrs.info === stopped);
    expect(seen.map((i) => i.attrs.reason)).toEqual(["stopped"]);
  });

  it("场景 57：对账之后执行器再来的 cancelled 结果不重复投递", async () => {
    const { sc, running, stopped } = await prepareAndCrash();
    await sc.settle();
    const before = sc.find("deliveries", {}).length;
    for (const id of [running, stopped]) {
      const [eff] = effectsOf(sc, `info:${id}`).filter((e) => e.type === "info.run");
      expect(eff).toBeDefined();
      // 对账已经把这个绑定平台进程的动作取消了。
      expect(eff!.status).toBe("cancelled");
      const statusBefore = sc.info.task(id).status;
      // 执行器照它的写法补交一条 cancelled（命令编号 cmd:eff:<动作>，没有结果）。
      const out = await sc.try(
        "executor",
        { type: "effect.result", payload: { effectId: eff!.effectId, effectType: "info.run", outcome: "cancelled", result: null, error: "动作被停止" } },
        `cmd:eff:${eff!.effectId}`,
      );
      expect(out.status).toBe("accepted");
      await sc.settle();
      expect(sc.info.task(id).status).toBe(statusBefore);
      expect(settledNotes(sc, eff!.effectId)).toContain(`信息搜集任务已经是 ${statusBefore}，结果不再处理`);
      expect(infoFailedOf(sc, id)).toHaveLength(1);
      expect(sc.deliveries({ kind: "info_result" }).filter((d) => d.attrs.info === id)).toHaveLength(0);
    }
    expect(sc.find("deliveries", {}).length).toBe(before);
    expect(dotItems(sc, sc.dotId).filter((i) => i.kind === "info_failed")).toHaveLength(2);
  });

  it("场景 57：queued 的照常启动，交回结果投给 Dot；重启摘要里不写它", async () => {
    const { sc, queued } = await prepareAndCrash();
    await sc.settle();
    const t = sc.info.task(queued);
    expect(t.status).toBe("completed");
    expect(t.startedAt).not.toBeNull();
    expect(sc.info.model.requestsOf(queued).length).toBeGreaterThanOrEqual(1);
    const ds = sc.deliveries({ kind: "info_result" }).filter((d) => d.attrs.info === queued);
    expect(ds).toHaveLength(1);
    expect(ds[0]!.source).toBe("agent");
    expect(ds[0]!.text).toContain("center-pad 的作者是某某（重启后才跑的）");
    expect(dotItems(sc, sc.dotId).some((i) => i.kind === "info_result" && i.attrs.info === queued)).toBe(true);
    expect(infoFailedOf(sc, queued)).toHaveLength(0);
    expect(sc.one("notifications", { kind: "restart_summary" }).body).not.toContain(queued);
  });

  it("场景 57：中断任务的花费照样计入日花费：去掉它就没到上限，算上它 Dot 就暂停", async () => {
    const { sc, running, stopped, queued, runningCost } = await prepareAndCrash();
    await sc.settle();
    // 中断的任务保留最后一次 info.usage 的用量。
    expect(sc.info.task(running).usage.costUsd).toBe(runningCost);
    expect(runningCost).toBeGreaterThan(0);
    const others = sc.info.task(stopped).usage.costUsd + sc.info.task(queued).usage.costUsd;
    expect(sc.find("dotTurns", { dotId: sc.dotId }).every((t) => !t.costUsd)).toBe(true);

    // 上限比"算上它"的总数高一点：照常工作。
    await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: others + runningCost * 1.5 } } } });
    sc.model.for(sc.dotId).say("收到。");
    await sc.tell("看看刚才的结果");
    await sc.settle();
    expect(sc.get("dots", sc.dotId).status).toBe("idle");
    expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(0);

    // 上限在"不算它"和"算上它"之间：Dot 发请求前就暂停，并通知你。
    await sc.run("user", { type: "settings.update", payload: { patch: { runaway: { dailyCostUsd: others + runningCost / 2 } } } });
    const reqs = sc.model.for(sc.dotId).requests.length;
    await sc.tell("再看看");
    await sc.settle();
    const dot = sc.get("dots", sc.dotId);
    expect(dot.status).toBe("paused");
    expect(dot.pauseReason).toBe("daily_cost");
    expect(sc.model.for(sc.dotId).requests).toHaveLength(reqs);
    // 到上限的通知是 budget_reached（m5-spec 6.5，C 块起）。
    const n = sc.one("notifications", { kind: "budget_reached" });
    expect(n.dotId).toBe(sc.dotId);
    expect(n.title).toBe("小点 的花费到了上限");
    expect(n.body).toContain("「小点」今天的花费到了上限");
  });
});
