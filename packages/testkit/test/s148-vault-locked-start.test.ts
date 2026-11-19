// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 148（m5-spec 9.9、9.10）：口令模式启动。
// 锁定 → 命令 423 → 待执行的动作、待投递的消息都没动 → 连错 3 次、按时等待 → 正确解锁 → 对账、Dot 被唤醒、动作执行。
// 第一个服务里：存一个密钥，经网页切到口令模式；Dot 暂停时你发一条消息（投递留在 pending），再停下动作执行器和 Dot 的运行时、
// 恢复 Dot（dot.wake 动作留在 effects 表里），正常关掉。第二个服务用同一个数据目录、同一个主密钥文件启动：停在锁定。
// 等待用场景的手动时钟（密钥库的等待按平台时钟算），不真的等。
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage } from "../src/index.ts";
import { PASS, WRONG, errorOf, jsonOf, vaultApp, web } from "./m5-vault-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

interface EffectRow {
  effect_id: string;
  effect_type: string;
  status: string;
  attempt_count: number;
}

function effectsOf(sc: Scenario, type: string): EffectRow[] {
  return sc.app.db.raw.prepare("SELECT effect_id, effect_type, status, attempt_count FROM effects WHERE effect_type = ? ORDER BY created_at").all(type) as unknown as EffectRow[];
}

test("场景 148：口令模式启动：锁定时命令 423、等着的活不动；连错 3 次按时等待，解锁后对账、Dot 被唤醒、动作执行", async () => {
  s = await Scenario.create({ http: true, app: vaultApp() });
  let sc = s;
  const dotId = sc.dotId;
  await sc.putSecret("openai", "sk-s148-openai-0000000000");

  // 经网页切到口令模式
  const w1 = await web(sc);
  const en = await w1("POST", "/vault/passphrase", { passphrase: PASS, acknowledgeLoss: true });
  expect(en.status).toBe(200);
  expect((await jsonOf(en)).vault).toMatchObject({ mode: "passphrase", state: "unlocked" });

  // 等着的活：Dot 暂停时你发的消息（投递 pending）；停下执行器和 Dot 的运行时后恢复 Dot（dot.wake 动作 pending）
  await sc.run("user", { type: "dot.pause", payload: { dotId } });
  await sc.tell("解锁以后把 README 看一遍");
  await sc.settle();
  const delivery = sc.deliveries({ status: "pending" });
  expect(delivery).toHaveLength(1);
  await sc.app.executor.stop();
  await sc.app.dots.stop();
  await sc.run("user", { type: "dot.resume", payload: { dotId } });
  const wake = effectsOf(sc, "dot.wake").filter((e) => e.status === "pending");
  expect(wake).toHaveLength(1);
  const turnsBefore = sc.find("dotMessages", { dotId }).length;

  // 正常关掉、用同一个数据目录和主密钥文件重新启动：停在锁定
  sc = await sc.restart({ app: vaultApp() });
  s = sc;
  expect(sc.app.gate()).toBe("locked");
  const w = await web(sc);
  expect(await jsonOf(await w("GET", "/vault"))).toMatchObject({ mode: "passphrase", state: "locked", secretCount: 1, failedAttempts: 0 });
  expect(await jsonOf(await w("GET", "/system"))).toMatchObject({ gate: "locked", vault: { mode: "passphrase", state: "locked" } });

  // 命令一律 423，读接口照常
  const msg = await w("POST", `/dots/${dotId}/messages`, { text: "锁着的时候发的" });
  expect(msg.status).toBe(423);
  expect((await errorOf(msg)).code).toBe("locked");
  expect((await w("PATCH", "/settings", { patch: {} })).status).toBe(423);
  expect((await w("GET", "/dots")).status).toBe(200);

  // 等着的活都没动：投递还是 pending，dot.wake 还是 pending、没试过；Dot 没跑
  await sc.settle();
  expect(sc.get("deliveries", delivery[0]!.id).status).toBe("pending");
  expect(effectsOf(sc, "dot.wake").find((e) => e.effect_id === wake[0]!.effect_id)).toMatchObject({ status: "pending", attempt_count: 0 });
  expect(sc.find("dotMessages", { dotId })).toHaveLength(turnsBefore);
  expect(sc.app.vault.values()).toEqual([]);

  // 连错 3 次：前两次马上 403；第 3 次以后要等 1 秒，没到时间 429 带 retryAfterMs，不算一次错误
  for (let i = 1; i <= 3; i++) {
    const r = await w("POST", "/vault/unlock", { passphrase: WRONG });
    expect(r.status).toBe(403);
    const e = await errorOf(r);
    expect(e.code).toBe("wrong_passphrase");
    expect(e.details).toMatchObject({ failedAttempts: i });
    // 手动时钟每读一次走 1 毫秒：第 3 次以后的等待是 1 秒减去中间读时钟走掉的几毫秒
    const ms = (e.details as { retryAfterMs: number }).retryAfterMs;
    if (i < 3) expect(ms).toBe(0);
    else expect(ms > 990 && ms <= 1000).toBe(true);
  }
  const early = await w("POST", "/vault/unlock", { passphrase: PASS });
  expect(early.status).toBe(429);
  expect(early.headers.get("retry-after")).toBe("1");
  const wait = (await errorOf(early)).details as { retryAfterMs: number; failedAttempts: number };
  expect(wait.failedAttempts).toBe(3);
  expect(wait.retryAfterMs).toBeGreaterThan(0);
  expect(wait.retryAfterMs).toBeLessThanOrEqual(1000);
  expect(await jsonOf(await w("GET", "/vault"))).toMatchObject({ state: "locked", failedAttempts: 3 });

  // 按时等待（手动时钟往前推）后口令对了：解锁，报告错了 3 次
  sc.clock!.advance(wait.retryAfterMs);
  sc.model.for(dotId).script(fauxAssistantMessage("好，我把 README 看一遍。"));
  const ok = await w("POST", "/vault/unlock", { passphrase: PASS });
  expect(ok.status).toBe(200);
  expect(await jsonOf(ok)).toMatchObject({ failedAttempts: 3, vault: { state: "unlocked" } });
  await sc.app.whenOpen();
  expect(sc.app.gate()).toBe("open");
  expect(await jsonOf(await w("GET", "/system"))).toMatchObject({ gate: "open" });

  // 对账、Dot 被唤醒、动作执行：投递送达，Dot 回了话，dot.wake 做完
  await sc.until("Dot 处理了锁定前的消息", () => sc.get("deliveries", delivery[0]!.id).status === "delivered");
  expect(effectsOf(sc, "dot.wake").find((e) => e.effect_id === wake[0]!.effect_id)?.status).toBe("succeeded");
  expect(sc.find("dotMessages", { dotId }).some((m) => JSON.stringify(m).includes("我把 README 看一遍"))).toBe(true);
  // 解锁记下了错了几次；少于 5 次不发通知
  expect(sc.events("vault.unlocked").at(-1)?.payload).toEqual({ failedAttempts: 3 });
  expect(sc.find("notifications", { kind: "vault_unlock_failures" })).toHaveLength(0);
  expect(sc.app.vault.reveal("openai")).toBe("sk-s148-openai-0000000000");
  // 解锁后命令照常
  expect((await w("POST", `/dots/${dotId}/messages`, { text: "解锁后发的" })).status).toBe(200);
});
