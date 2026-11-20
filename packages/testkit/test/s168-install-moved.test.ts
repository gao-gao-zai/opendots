// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 168（m6-spec 4.9 第 2 点）：换了安装位置。服务在 <配置目录>/install.json 记上次的 nodeExe 和 mcpShim
// （opendots-mcp 命令里写死的两个路径）；启动时这次的不一样：
// - 没有生效的外部程序令牌：不提醒，记下新位置；
// - 有生效的令牌：提醒一次"OpenDots 的安装位置变了，加进 Claude、Codex 的 opendots-mcp 命令要重新复制"（链到令牌页），记下新位置；
// - 记下以后同一个位置再启动不再提醒；令牌都吊销了也不提醒。
// "上次的位置"在重启前改 install.json 模拟（比如上次是装好的版本、这次是开发版）；提醒经 app 的 installNotice 收下来
// （收件箱的命令还没有，见 B 块报告）。配置目录在场景的临时主目录里（<临时根目录>/home/.config/opendots），不碰真的 ~/.config。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import type { OpenDotsOptions } from "@opendots/server";
import { Scenario } from "../src/index.ts";
import { activeToken, browser } from "./m5-d-token-helpers.ts";

type InstallMovedNotice = Parameters<NonNullable<OpenDotsOptions["installNotice"]>>[0];

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 上次的位置：装好的版本。 */
const INSTALLED = { nodeExe: "/opt/OpenDots/node/bin/node", mcpShim: "/opt/OpenDots/app/opendots-mcp.mjs" };
/** 这次的位置：开发版（服务跑在这个 Node 上，小程序是 cli/mcp-shim-main.ts）。 */
const DEV = { nodeExe: process.execPath, mcpShim: fileURLToPath(new URL("../../server/src/cli/mcp-shim-main.ts", import.meta.url)) };

const recordFile = (sc: Scenario) => join(sc.root, "home", ".config", "opendots", "install.json");
const readRecord = (sc: Scenario) => JSON.parse(readFileSync(recordFile(sc), "utf8")) as Record<string, unknown>;
/** 重启前把 install.json 改成"上次是装好的版本"。 */
const lastRunWasInstalled = (sc: Scenario) => () => writeFileSync(recordFile(sc), JSON.stringify({ version: 1, ...INSTALLED, recordedAt: "2026-11-01T00:00:00.000Z" }));

test("场景 168：换了安装位置：没有令牌不提醒；有生效的令牌提醒一次（文字照 spec），同一个位置不再提醒；令牌吊销了不提醒", async () => {
  const notices: InstallMovedNotice[] = [];
  const app = { port: 0, installNotice: async (n: InstallMovedNotice) => void notices.push(n) };
  s = await Scenario.create({ app });

  // 第一次启动：只记下，不提醒
  expect(readRecord(s)).toMatchObject({ version: 1, ...DEV });
  expect(notices).toEqual([]);

  // 上次是装好的版本，没有令牌：不提醒，记下这次的
  s = await s.restart({ app, beforeStart: lastRunWasInstalled(s) });
  expect(notices).toEqual([]);
  expect(readRecord(s)).toMatchObject(DEV);

  // 领一个令牌（外部程序用它跑 opendots-mcp）
  const web = await browser(s);
  const tok = await activeToken(web, s, "operate", "终端Claude");

  // 上次是装好的版本，有生效的令牌：提醒一次
  s = await s.restart({ app, beforeStart: lastRunWasInstalled(s) });
  expect(notices).toHaveLength(1);
  const n = notices[0]!;
  expect(`${n.title}，${n.body}`.startsWith("OpenDots 的安装位置变了，加进 Claude、Codex 的 opendots-mcp 命令要重新复制")).toBe(true);
  expect(n.body).toContain("令牌页");
  expect(n).toMatchObject({ previous: INSTALLED, current: DEV });
  expect(n.body).toContain(DEV.mcpShim);
  expect(readRecord(s)).toMatchObject(DEV);

  // 同一个位置再启动：不再提醒
  s = await s.restart({ app });
  expect(notices).toHaveLength(1);

  // 令牌吊销了，又换了位置：不提醒
  const web2 = await browser(s);
  expect((await web2.command("POST", `/api-tokens/${tok.tokenId}/revoke`)).status).toBe(200);
  s = await s.restart({ app, beforeStart: lastRunWasInstalled(s) });
  expect(notices).toHaveLength(1);
  expect(readRecord(s)).toMatchObject(DEV);
}, 60_000);
