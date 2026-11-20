// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 164（m6-spec 11.4、4.8，不变量 14）：控制模式下在网页上搬数据目录。
// state.phase：open → moving（quiesce() 之前设了搬家标记）→ 同进程重启（starting）→ open；端口不变；控制通道不断
// （hello 只有一条、同一个进程，没有 bye）；新一轮的 dataDir 是新位置。正常启动、正常关闭的全过程从不出现 moving。
// 重启以后：按指针在新位置上启动，照常 open，也没有 moving。
// 数据目录用临时 HOME 下的默认位置（不设 OPENDOTS_DATA_DIR：用环境变量指定的目录搬完还要你改环境变量）。
// 浏览器的会话由 seedWebSession 在进程内先配好（控制模式下服务不打印配对链接）。不调任何模型。
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { FakeTray, seedWebSession, trayWebClient, type TrayRun } from "../src/index.ts";

let tray: FakeTray | null = null;
afterEach(async () => {
  await tray?.close();
  tray = null;
});

function phases(run: TrayRun): string[] {
  const out: string[] = [];
  for (const s of run.states()) if (out.at(-1) !== s.phase) out.push(s.phase);
  return out;
}

const portOf = (url: string) => Number(new URL(url).port);

test.runIf(process.platform === "linux")("场景 164：控制模式下搬数据目录：open → moving → starting → open，端口不变、通道不断；正常启动、关闭不出现 moving", async () => {
  tray = new FakeTray({ dataDir: null });
  const from = join(tray.home, ".opendots");
  const to = join(tray.root, "moved");
  const { cookie } = await seedWebSession(tray, { dataDir: from });

  const run = tray.launch();
  await run.waitFor("hello");
  run.hello();
  const open = await run.waitForState((s) => s.phase === "open", { label: "state.phase 是 open" });
  expect(open.dataDir).toBe(from);
  const port = portOf(open.url!);
  // 正常启动的过程没有 moving
  expect(phases(run)).toEqual(["open"]);

  const web = trayWebClient(port, cookie);
  const check = await web("POST", "/data-dir/check", { target: to });
  expect(check.status).toBe(200);
  const checked = (await check.json()) as { ok: boolean; warnings: { code: string }[] };
  expect(checked.ok).toBe(true);
  const r = await web("POST", "/data-dir/relocate", { target: to, acceptWarnings: checked.warnings.map((w) => w.code) });
  expect(r.status, await r.clone().text()).toBe(202);

  const moved = await run.waitForState((s) => s.phase === "open" && s.dataDir === to, { label: "搬完在新位置 open", timeoutMs: 60_000 });
  expect(portOf(moved.url!)).toBe(port);
  expect(phases(run)).toEqual(["open", "moving", "starting", "open"]);
  // 控制通道不断：同一个进程，hello 只有一条，没有 bye、fatal
  expect(run.exit).toBeNull();
  expect(run.of("hello")).toEqual([expect.objectContaining({ pid: run.pid })]);
  expect(run.of("bye")).toEqual([]);
  expect(run.of("fatal")).toEqual([]);
  // 不是 null 的地址都是同一个端口
  for (const s of run.states()) if (s.url) expect(portOf(s.url)).toBe(port);
  // moving 期间报的还是旧目录；新一轮从新目录开始
  expect(run.states().filter((s) => s.phase === "moving").every((s) => s.dataDir === from)).toBe(true);

  // 正常关闭：stopping，不是 moving
  const before = run.states().length;
  run.send({ t: "shutdown", reason: "user" });
  expect((await run.waitExit()).code).toBe(0);
  expect(run.messages.at(-1)).toEqual({ t: "bye", reason: "tray" });
  expect(run.states().slice(before).map((s) => s.phase)).not.toContain("moving");
  expect(run.nonProtocol).toEqual([]);

  // 重启以后：按指针在新位置启动，照常 open，全程没有 moving
  const again = tray.launch();
  const reopened = await again.waitForState((s) => s.phase === "open", { label: "重启后 open" });
  expect(reopened.dataDir).toBe(to);
  again.send({ t: "shutdown", reason: "user" });
  expect((await again.waitExit()).code).toBe(0);
  expect(phases(again)).toEqual(["open", "stopping"]);
}, 180_000);
