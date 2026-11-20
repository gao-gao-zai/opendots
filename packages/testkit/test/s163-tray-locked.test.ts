// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 163（m6-spec 11.4、4.7、4.8）：口令模式下由托盘起服务。
// - 启动后停在锁定：state.phase 是 locked（HTTP 已经起来，url 有实际端口）；
// - 锁定时托盘发 pause：不提交，回 ack {ok: false}，原因和 HTTP 回 423 时一样；
// - 在网页上解锁以后 phase 变成 open；这时 pause 不再因为关口被拒（全局暂停的决策函数是 C2 块的，没合进来之前照实回拒绝的原因）；
// - 全过程不出现 moving；
// - 锁定时只发一条"OpenDots 已锁定：点这里解锁"的气泡（第 5.8 节），点它回首页（网页的解锁页）；锁定期间再报几次 state 也不再发；
// - 重启以后：照旧是口令模式，又停在锁定，又是一条"已锁定"。
// 主密钥文件、浏览器的会话由 seedWebSession 在进程内先准备好（默认的 Argon2 参数，main.ts 读得了）。不调任何模型。
import { afterEach, expect, test } from "vitest";
import { FakeTray, seedWebSession, trayWebClient, type TrayRun } from "../src/index.ts";

let tray: FakeTray | null = null;
afterEach(async () => {
  await tray?.close();
  tray = null;
});

const PASS = "seven quiet herons over the reservoir";
const LOCKED = "已锁定：先输入口令解锁";
/** 锁定时给托盘的那一条气泡（control/notify.ts 的 TRAY_NOTIFY_TEXT）。 */
const LOCKED_NOTE = { title: "OpenDots 已锁定", body: "点这里解锁" };

function portOf(run: TrayRun): number {
  return Number(new URL(run.lastState()!.url!).port);
}

test.runIf(process.platform === "linux")("场景 163：口令模式启动 → locked；锁定时 pause 回 ack ok:false；解锁后 open；重启以后又锁定", async () => {
  tray = new FakeTray();
  const { cookie } = await seedWebSession(tray, { passphrase: PASS });

  const run = tray.launch();
  await run.waitFor("hello");
  run.hello();
  const locked = await run.waitForState((s) => s.phase === "locked", { label: "state.phase 是 locked" });
  expect(locked.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  expect(locked.dataDir).toBe(tray.dataDir);
  // 锁定之前没报过别的阶段（第一条 state 就是 locked：启动完成之前不发 state）
  expect(run.states()[0]!.phase).toBe("locked");
  // 只发一条"已锁定"
  const note = await run.waitFor("notify", (m) => m.title === LOCKED_NOTE.title, { label: "已锁定的气泡" });
  expect(note).toEqual({ t: "notify", id: note.id, ...LOCKED_NOTE });
  let from0 = run.messages.length;
  run.send({ t: "open", notifyId: note.id });
  expect((await run.waitFor("open.url", () => true, { from: from0 })).url).toBe(locked.url);

  // 锁定时 pause：ack ok:false，原因同 423
  let from = run.messages.length;
  run.send({ t: "pause" });
  expect(await run.waitFor("ack", () => true, { from })).toEqual({ t: "ack", of: "pause", ok: false, message: LOCKED });
  from = run.messages.length;
  run.send({ t: "resume" });
  expect(await run.waitFor("ack", () => true, { from })).toEqual({ t: "ack", of: "resume", ok: false, message: LOCKED });
  expect(run.of("notify")).toEqual([note]);

  // 网页上解锁
  const web = trayWebClient(portOf(run), cookie);
  const r = await web("POST", "/vault/unlock", { passphrase: PASS });
  expect(r.status, await r.clone().text()).toBe(200);
  await run.waitForState((s) => s.phase === "open", { label: "解锁后 state.phase 是 open" });

  // 解锁以后：不再因为锁定被拒。C2 块合进来之前决策函数是占位（拒绝），照实回它的原因；合进来以后是 ok:true
  from = run.messages.length;
  run.send({ t: "pause" });
  const ack = await run.waitFor("ack", () => true, { from });
  expect(ack.of).toBe("pause");
  expect(ack.message).not.toBe(LOCKED);
  if (!ack.ok) expect(ack.message).toBeTruthy();
  if (ack.ok) {
    await run.waitForState((s) => s.paused !== null, { label: "state.paused 有值" });
    run.send({ t: "resume" });
    await run.waitForState((s) => s.paused === null, { label: "继续以后 state.paused 为 null" });
  }

  run.send({ t: "shutdown", reason: "user" });
  expect((await run.waitExit()).code).toBe(0);
  expect(run.messages.at(-1)).toEqual({ t: "bye", reason: "tray" });
  expect(run.nonProtocol).toEqual([]);
  expect(run.states().some((s) => s.phase === "moving")).toBe(false);
  const seen: string[] = [];
  for (const s of run.states()) if (seen.at(-1) !== s.phase) seen.push(s.phase);
  // 解锁后第 6 步在后台做（starting），做完 open
  expect(seen[0]).toBe("locked");
  expect(seen.filter((p) => p !== "starting")).toEqual(["locked", "open", "stopping"]);
  // 整个过程只有那一条
  expect(run.of("notify")).toEqual([note]);

  // 重启以后：照旧口令模式，又停在锁定
  const again = tray.launch();
  await again.waitFor("hello");
  again.hello();
  await again.waitForState((s) => s.phase === "locked", { label: "重启后 state.phase 是 locked" });
  const note2 = await again.waitFor("notify", () => true, { label: "重启后已锁定的气泡" });
  expect(note2).toEqual({ t: "notify", id: note2.id, ...LOCKED_NOTE });
  from0 = again.messages.length;
  again.send({ t: "pause" });
  expect(await again.waitFor("ack", () => true, { from: from0 })).toEqual({ t: "ack", of: "pause", ok: false, message: LOCKED });
  expect(again.of("notify")).toEqual([note2]);
  again.closeStdin();
  expect((await again.waitExit()).code).toBe(0);
  expect(again.messages.at(-1)).toEqual({ t: "bye", reason: "eof" });
}, 180_000);
