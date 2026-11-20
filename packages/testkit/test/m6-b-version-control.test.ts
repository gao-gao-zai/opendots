// SPDX-License-Identifier: GPL-3.0-or-later
// --version 和 --control-stdio 一起给（对抗审查 E3）：控制模式下不认 --version，照常启动——stdout 上只有协议
// （hello 里带版本、之后照常 state，关 stdin 时 bye {reason: "eof"}、退出码 0），没有一行裸的版本号。
// 用假托盘（testkit 的 fake-tray.ts）起真的 main.ts：临时 HOME、配置目录、数据目录，端口 0，PATH 只有 git 和 node。
import { afterEach, expect, test } from "vitest";
import { VERSION } from "@opendots/server";
import { FakeTray } from "../src/index.ts";

let tray: FakeTray | null = null;
afterEach(async () => {
  await tray?.close();
  tray = null;
});

test("--control-stdio 加 --version：不打印裸的版本号，照常启动到 open，关 stdin 发 bye 退出", async () => {
  tray = new FakeTray();
  const run = tray.launch({ args: ["--control-stdio", "--version"] });
  const hello = await run.waitFor("hello");
  expect(hello).toMatchObject({ t: "hello", version: VERSION, pid: run.pid });
  run.hello();
  await run.waitForState((s) => s.phase === "open", { label: "state.phase 是 open" });
  run.closeStdin();
  expect(await run.waitExit()).toEqual({ code: 0, signal: null });
  expect(run.messages.at(-1)).toEqual({ t: "bye", reason: "eof" });
  expect(run.nonProtocol).toEqual([]);
  expect(run.stdoutLines).not.toContain(VERSION);
}, 60_000);

test("只给 --version（终端里）：只打印版本号、以 0 退出，不发 hello", async () => {
  tray = new FakeTray();
  const run = tray.launch({ args: ["--version"] });
  expect(await run.waitExit()).toEqual({ code: 0, signal: null });
  expect(run.stdoutLines).toEqual([VERSION]);
  expect(run.messages).toEqual([]);
}, 60_000);
