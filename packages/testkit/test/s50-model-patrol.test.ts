// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 50（m2-spec 9.2）：模型巡检。有运行中的 Agent 时，满 15 分钟巡检一次，摘要里有时长、工具调用次数、中间消息条数，
// 中间消息随这一批送达；只有 `waiting` 的 Agent 时不巡检；等审批回到 `running` 后重新计时；Dot 暂停时不巡检；总 Dot 不巡检；
// 复核不通过之后，下一个间隔照样巡检；间隔小于 5 分钟、或不比缓存有效期短 5 分钟以上时被拒（5.2，D-30、D-143）。
import { ids } from "@opendots/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, envelopeItems, textOf } from "../src/index.ts";
import {
  MIN,
  batchWith,
  holdCommand,
  nextPatrol,
  openAllGates,
  patchSettings,
  patrols,
  quietM1Watchdog,
  spawn,
} from "./helpers/g3-board-patrol.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  openAllGates();
  await s?.close();
  s = null;
});

/** Agent 的轮次一直不结束（脚本什么都不做），由测试自己发条目。 */
const holdTurn = () => {};

/** 模型巡检的命令回执（命令编号 cmd:wd:model_patrol:<dotId>:<seq>）。 */
function patrolReceipts(sc: Scenario, dotId: string): { command_id: string; status: string }[] {
  return sc.app.db.raw
    .prepare("SELECT command_id, status FROM command_receipts WHERE command_id LIKE ? ORDER BY accepted_at, rowid")
    .all(`cmd:wd:model_patrol:${dotId}:%`) as { command_id: string; status: string }[];
}

function skippedFor(sc: Scenario, objectId: string): string[] {
  return sc
    .events("timer.skipped")
    .map((e) => e.payload as { commandType: string; objectId: string; reason: string })
    .filter((p) => p.commandType === "watchdog.fire" && p.objectId === objectId)
    .map((p) => p.reason);
}

function patrolFired(sc: Scenario, dotId: string): number {
  return sc.events("watchdog.fired").filter((e) => {
    const p = e.payload as { rule: string; objectId: string };
    return p.rule === "model_patrol" && p.objectId === dotId;
  }).length;
}

/** 摘要里这个 Agent 的那一行。 */
function agentLine(text: string, agentId: string): string {
  const line = text.split("\n").find((l) => l.startsWith(`- ${agentId}「`));
  if (!line) throw new Error(`摘要里没有 ${agentId} 那一行：\n${text}`);
  return line;
}

async function runningAgent(sc: Scenario, title: string, dotId = sc.dotId): Promise<string> {
  const a = await spawn(sc, { title, dotId });
  await sc.until(`${title} 在跑`, () => sc.get("agents", a).status === "running" && sc.codex.session(a)?.activeTurnId != null);
  return a;
}

describe("场景 50：模型巡检", () => {
  it("有运行中的 Agent：开始跑满 15 分钟巡检一次，之后每 15 分钟一次；摘要里有连续运行时长、工具调用次数、中间消息条数，中间消息随这一批送达", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const a = await runningAgent(sc, "补齐登录接口");
    const since = Date.parse(sc.get("agents", a).runningSince!);
    const sess = sc.codex.session(a)!;
    sess.command("npm test", "completed");
    sess.command("npm run lint", "completed");
    sess.command("git status", "completed");
    sess.message("中间进度：读完了路由");
    sess.message("中间进度：写好了第一个接口");
    await sc.settle();
    const interims = sc.deliveries({ kind: "interim" });
    expect(interims.map((d) => d.status)).toEqual(["held", "held"]);

    // 头 14 分钟不巡检。
    await sc.advanceBy(14 * MIN);
    expect(patrols(sc)).toHaveLength(0);
    expect(patrolReceipts(sc, sc.dotId)).toEqual([]);

    // 满 15 分钟：巡检一次。
    const p1 = await nextPatrol(sc);
    const at1 = Date.parse(p1.createdAt);
    expect(at1 - since).toBeGreaterThanOrEqual(15 * MIN);
    expect(at1 - since).toBeLessThan(15 * MIN + 31_000);
    expect(patrols(sc)).toHaveLength(1);
    expect(p1).toMatchObject({ source: "platform", kind: "patrol", attrs: { patrol: "0" } });
    expect(p1.text).toMatch(/^模型巡检（第 1 次）。手下运行中的 Agent：\n/);
    const line1 = agentLine(p1.text, a);
    expect(line1.startsWith(`- ${a}「补齐登录接口」[running] 没有任务单：`)).toBe(true);
    expect(line1).toContain("这次连续运行 15 分钟（不含等审批的时间）");
    expect(line1).toContain("自上次巡检调用工具 3 次（这一轮共 3 次）");
    expect(line1).toContain("新的中间消息 2 条，随本批送达");
    expect(line1).toMatch(/最后一次动静在 1[45] 分钟前/);
    expect(patrolReceipts(sc, sc.dotId)).toEqual([{ command_id: `cmd:wd:model_patrol:${sc.dotId}:0`, status: "accepted" }]);
    expect(patrolFired(sc, sc.dotId)).toBe(1);
    expect(sc.get("dots", sc.dotId).patrol).toEqual({ seq: 1, lastAt: p1.createdAt });

    // 中间消息随这一批送达：和摘要在同一条消息里，摘要里只写条数、不另抄一遍。
    const batch = batchWith(sc, "模型巡检（第 1 次）");
    const items = envelopeItems(batch.text);
    expect(items.filter((i) => i.kind === "interim").map((i) => [i.source, i.text])).toEqual([
      ["agent", "中间进度：读完了路由"],
      ["agent", "中间进度：写好了第一个接口"],
    ]);
    expect(items.filter((i) => i.kind === "patrol").map((i) => [i.source, i.attrs.patrol])).toEqual([["platform", "0"]]);
    expect(p1.text).not.toContain("读完了路由");
    const delivered = sc.get("deliveries", p1.id);
    expect(delivered.status).toBe("delivered");
    for (const d of interims) expect(sc.get("deliveries", d.id)).toMatchObject({ status: "delivered", deliveredAt: delivered.deliveredAt });
    expect(sc.model.for(sc.dotId).requests.some((r) => textOf(r.messages.at(-1)) === batch.text)).toBe(true);

    // 第二次：又跑了 15 分钟；工具调用只算上次巡检之后的；没有新的中间消息就不写。
    sess.command("npm test -- --run", "completed");
    sess.command("npm run build", "completed");
    await sc.settle();
    await sc.advanceBy(14 * MIN);
    expect(patrols(sc)).toHaveLength(1);
    const p2 = await nextPatrol(sc);
    expect(Date.parse(p2.createdAt) - at1).toBeGreaterThanOrEqual(15 * MIN);
    expect(p2.attrs.patrol).toBe("1");
    expect(p2.text).toMatch(/^模型巡检（第 2 次，距上次 15 分钟）。手下运行中的 Agent：\n/);
    const line2 = agentLine(p2.text, a);
    expect(line2).toContain("这次连续运行 30 分钟（不含等审批的时间）");
    expect(line2).toContain("自上次巡检调用工具 2 次（这一轮共 5 次）");
    expect(line2).not.toContain("中间消息");
    expect(patrolReceipts(sc, sc.dotId).map((r) => r.command_id)).toEqual([`cmd:wd:model_patrol:${sc.dotId}:0`, `cmd:wd:model_patrol:${sc.dotId}:1`]);
  });

  it("只有 waiting 的 Agent 时不巡检；等审批回到 running 后重新计时：回来后满 15 分钟才巡检，时长从回来那一刻算", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const a = await runningAgent(sc, "装依赖");
    const { id: reqId } = sc.codex.session(a)!.request({ kind: "agent_approval", title: "运行 npm install", body: "npm install" });
    await sc.until("Agent 在等审批", () => sc.get("agents", a).status === "waiting");

    // 等了你 25 分钟：不巡检，看门狗也不发 model_patrol。
    await sc.advanceBy(25 * MIN);
    expect(patrols(sc)).toHaveLength(0);
    expect(patrolReceipts(sc, sc.dotId)).toEqual([]);
    expect(skippedFor(sc, sc.dotId)).toEqual([]);

    await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "accept", text: null } });
    await sc.until("Agent 回到 running", () => sc.get("agents", a).status === "running");
    const back = Date.parse(sc.get("agents", a).runningSince!);
    // runningSince 从回来那一刻算，不是一开始派出去的时候。
    expect(back - Date.parse(sc.get("agents", a).createdAt)).toBeGreaterThanOrEqual(25 * MIN);

    // 回来的头 14 分钟不巡检，满 15 分钟巡检。
    await sc.advanceBy(14 * MIN);
    expect(patrols(sc)).toHaveLength(0);
    const p = await nextPatrol(sc);
    expect(Date.parse(p.createdAt) - back).toBeGreaterThanOrEqual(15 * MIN);
    expect(Date.parse(p.createdAt) - back).toBeLessThan(15 * MIN + 31_000);
    expect(agentLine(p.text, a)).toContain("这次连续运行 15 分钟（不含等审批的时间）");
  });

  it("waiting 的 Agent 不算运行中：有别的 Agent 在跑时照常巡检，等审批的那个单列在'在等你的'里", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const waiting = await runningAgent(sc, "等审批的 Agent");
    sc.codex.session(waiting)!.request({ kind: "agent_approval", title: "运行 rm -rf build", body: "rm -rf build" });
    await sc.until("在等审批", () => sc.get("agents", waiting).status === "waiting");
    await sc.advanceBy(3 * MIN);
    const running = await runningAgent(sc, "在跑的 Agent");
    const since = Date.parse(sc.get("agents", running).runningSince!);

    const p = await nextPatrol(sc);
    expect(Date.parse(p.createdAt) - since).toBeGreaterThanOrEqual(15 * MIN);
    expect(agentLine(p.text, running)).toContain("[running]");
    expect(p.text).toMatch(new RegExp(`在等你的（不算运行中）：${waiting}「等审批的 Agent」等审批 1[89] 分钟。`));
    expect(p.text.split("\n").filter((l) => l.startsWith(`- ${waiting}`))).toEqual([]);
  });

  it("Dot 暂停时不巡检：到点了也不投；恢复后照常巡检", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const a = await runningAgent(sc, "跑测试");
    await sc.advanceBy(5 * MIN);
    await sc.run("user", { type: "dot.pause", payload: { dotId: sc.dotId } });
    await sc.settle();

    await sc.advanceBy(25 * MIN);
    expect(sc.get("dots", sc.dotId).status).toBe("paused");
    expect(sc.get("agents", a).status).toBe("running");
    expect(patrols(sc)).toHaveLength(0);
    expect(patrolReceipts(sc, sc.dotId)).toEqual([]);
    expect(patrolFired(sc, sc.dotId)).toBe(0);

    await sc.run("user", { type: "dot.resume", payload: { dotId: sc.dotId } });
    const p = await nextPatrol(sc, sc.dotId, 2 * MIN);
    expect(p.attrs.patrol).toBe("0");
    expect(agentLine(p.text, a)).toContain("这次连续运行 3");
  });

  it("总 Dot 不巡检：专业 Dot 照常巡检时它收不到摘要，看门狗不给它发；直接提交 model_patrol 也只记 timer.skipped", async () => {
    s = await Scenario.create({ chief: true, dots: [{ name: "后端" }], script: holdTurn });
    const sc = s;
    const chief = sc.chiefDotId;
    await quietM1Watchdog(sc);
    await runningAgent(sc, "后端的 Agent");

    await nextPatrol(sc);
    expect(patrols(sc, chief)).toHaveLength(0);
    expect(patrolReceipts(sc, chief)).toEqual([]);

    const out = await sc.app.run(
      "watchdog",
      { type: "watchdog.fire", payload: { rule: "model_patrol", objectId: chief, version: 0, repeat: null } },
      ids.watchdog("model_patrol", chief, 0),
    );
    expect(out.status).toBe("accepted");
    await sc.settle();
    expect(skippedFor(sc, chief)).toEqual(["总 Dot 不巡检"]);
    expect(patrols(sc, chief)).toHaveLength(0);
    expect(patrolFired(sc, chief)).toBe(0);
    // 复核不通过也推进 seq，lastAt 不动。
    expect(sc.get("dots", chief).patrol).toEqual({ seq: 1, lastAt: null });
  });

  it("复核不通过之后，下一个间隔照样巡检：seq 照样推进（lastAt 不动），下一次用新的命令编号", async () => {
    s = await Scenario.create({ script: holdTurn });
    const sc = s;
    await quietM1Watchdog(sc);
    const a = await runningAgent(sc, "写迁移脚本");

    // 看门狗判断到点、提交 model_patrol 的那一刻卡住；这期间你暂停了 Dot。
    const gate = holdCommand(sc, (c) => c.body.type === "watchdog.fire" && c.body.payload.rule === "model_patrol");
    await sc.advanceBy(15 * MIN + 30_000);
    await gate.entered;
    expect(patrols(sc)).toHaveLength(0);
    await sc.run("user", { type: "dot.pause", payload: { dotId: sc.dotId } });
    await sc.settle();
    gate.open();
    await sc.settle();

    expect(skippedFor(sc, sc.dotId)).toEqual(["Dot 处于 paused，不巡检"]);
    expect(patrolReceipts(sc, sc.dotId)).toEqual([{ command_id: `cmd:wd:model_patrol:${sc.dotId}:0`, status: "accepted" }]);
    expect(sc.get("dots", sc.dotId).patrol).toEqual({ seq: 1, lastAt: null });
    // 推进 seq 写了一条 dot.updated（5.2）。
    expect(
      sc.events("dot.updated").filter((e) => {
        const p = e.payload as { id: string; patrol?: { seq: number; lastAt: string | null } };
        return p.id === sc.dotId && p.patrol?.seq === 1 && p.patrol.lastAt === null;
      }).length,
    ).toBeGreaterThan(0);
    expect(patrols(sc)).toHaveLength(0);

    // 恢复后：新的编号（seq=1），不会命中上一条的回执，照样巡检。
    await sc.run("user", { type: "dot.resume", payload: { dotId: sc.dotId } });
    const p1 = await nextPatrol(sc, sc.dotId, 2 * MIN);
    expect(p1.attrs.patrol).toBe("1");
    // 摘要的"第 N 次"是 seq + 1：前面跳过过一次，所以写第 2 次（m2-impl-notes C 块第 2 节"模型巡检"第 1 条）。
    expect(p1.text).toMatch(/^模型巡检（第 2 次）。/);
    expect(agentLine(p1.text, a)).toContain("[running]");
    // 再下一个间隔也照常。
    const p2 = await nextPatrol(sc);
    expect(Date.parse(p2.createdAt) - Date.parse(p1.createdAt)).toBeGreaterThanOrEqual(15 * MIN);
    expect(p2.attrs.patrol).toBe("2");
    expect(patrolReceipts(sc, sc.dotId).map((r) => r.command_id)).toEqual([0, 1, 2].map((n) => `cmd:wd:model_patrol:${sc.dotId}:${n}`));
  });

  it("巡检间隔小于 5 分钟、或者不比模型的缓存有效期短 5 分钟以上时，dot.create、dot.update、settings.update 都拒绝；默认 15 分钟两边都满足", async () => {
    s = await Scenario.create();
    const sc = s;
    const create = (name: string, provider: string, patrolIntervalMin: number | null) =>
      sc.try("user", { type: "dot.create", payload: { name, model: { provider, modelId: `${provider}-model` }, projectIds: [sc.projectId], patrolIntervalMin } });
    const update = (dotId: string, patch: Record<string, unknown>) => sc.try("user", { type: "dot.update", payload: { dotId, ...patch } });

    // 下限 5 分钟。
    expect(await create("甲", "faux", 4)).toMatchObject({ status: "rejected", message: "巡检间隔不能小于 5 分钟" });
    expect(await create("甲", "faux", 5)).toMatchObject({ status: "accepted" });
    // Anthropic 缓存 60 分钟：间隔最多 55。
    expect(await create("乙", "anthropic", 56)).toMatchObject({ status: "rejected", message: expect.stringContaining("巡检间隔 56 分钟太长") });
    expect(await create("乙", "anthropic", 55)).toMatchObject({ status: "accepted" });
    // OpenAI 缓存 30 分钟：间隔最多 25。
    expect(await create("丙", "openai", 26)).toMatchObject({ status: "rejected", message: expect.stringContaining("巡检间隔 26 分钟太长") });
    expect(await create("丙", "openai", 25)).toMatchObject({ status: "accepted" });
    // 别的供应商不知道缓存多久，不校验。
    expect(await create("丁", "deepseek", 240)).toMatchObject({ status: "accepted" });
    // 默认的 15 分钟两边都满足。
    const dA = await create("戊", "anthropic", null);
    const dO = await create("己", "openai", null);
    expect(dA.status).toBe("accepted");
    expect(dO.status).toBe("accepted");
    const openaiDot = (dO as { result: { dotId: string } }).result.dotId;

    // settings.update：小于 5 分钟由设置结构拒绝（说明里写出是哪一项）；改默认间隔时，没设自己间隔的 Dot 逐个按它的模型核对。
    expect(await sc.try("user", { type: "settings.update", payload: { patch: { patrol: { intervalMin: 4 } } } })).toMatchObject({
      status: "rejected",
      message: "设置不合法：patrol.intervalMin 不能小于 5",
    });
    expect(await sc.try("user", { type: "settings.update", payload: { patch: { patrol: { intervalMin: 40 } } } })).toMatchObject({
      status: "rejected",
      message: expect.stringMatching(/^己：巡检间隔 40 分钟太长/),
    });
    expect(sc.app.store.settings().patrol.intervalMin).toBe(15);
    await patchSettings(sc, { patrol: { intervalMin: 25 } });
    expect(sc.app.store.settings().patrol.intervalMin).toBe(25);

    // dot.update：同样的规则；改模型时按新模型核对原来的间隔。
    expect(await update(sc.dotId, { patrolIntervalMin: 4 })).toMatchObject({ status: "rejected", message: "巡检间隔不能小于 5 分钟" });
    expect(await update(sc.dotId, { patrolIntervalMin: 40 })).toMatchObject({ status: "accepted" });
    expect(await update(sc.dotId, { model: { provider: "openai", modelId: "gpt-x" } })).toMatchObject({
      status: "rejected",
      message: expect.stringContaining("巡检间隔 40 分钟太长"),
    });
    expect(await update(openaiDot, { patrolIntervalMin: 26 })).toMatchObject({ status: "rejected", message: expect.stringContaining("巡检间隔 26 分钟太长") });
    expect(await update(openaiDot, { patrolIntervalMin: 20 })).toMatchObject({ status: "accepted" });
    expect(sc.get("dots", openaiDot).patrolIntervalMin).toBe(20);
    expect(sc.get("dots", sc.dotId).model?.provider).toBe("faux");

    // 没设自己间隔的 Dot 用默认间隔：新建、改模型时按默认间隔核对。己有了自己的间隔，默认间隔可以改成 40（Anthropic 的 55 以内）。
    await patchSettings(sc, { patrol: { intervalMin: 40 } });
    expect(sc.app.store.settings().patrol.intervalMin).toBe(40);
    expect(await create("庚", "openai", null)).toMatchObject({ status: "rejected", message: expect.stringContaining("巡检间隔 40 分钟太长") });
    expect(await create("庚", "openai", 20)).toMatchObject({ status: "accepted" });
    const anthropicDot = (dA as { result: { dotId: string } }).result.dotId;
    expect(await update(anthropicDot, { model: { provider: "openai", modelId: "gpt-x" } })).toMatchObject({
      status: "rejected",
      message: expect.stringContaining("巡检间隔 40 分钟太长"),
    });
    expect(sc.get("dots", anthropicDot).model?.provider).toBe("anthropic");
  });
});
