// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 168（m6-spec 4.9 第 2 点）：换了安装位置。服务在 <配置目录>/install.json 记上次的 nodeExe 和 mcpShim
// （opendots-mcp 命令里写死的两个路径）；启动时这次的不一样：
// - 没有生效的外部程序令牌：不提醒，记下新位置；
// - 有生效的令牌：收件箱发一条通知"OpenDots 的安装位置变了，加进 Claude、Codex 的 opendots-mcp 命令要重新复制"（链到令牌页），记下新位置；
// - 记下以后同一个位置再启动不再提醒；令牌都吊销了也不提醒；
// - 没有 install.json、但已经有生效的令牌（里程碑 5 时领的，审查 R1）：位置不明，提醒一次，重启以后不再提醒。
// 通知走真的路径：app 默认的 installNotice 提交 install.moved（core 的 handlers/install.ts），这里从网页的 GET /notifications 读收件箱。
// "上次的位置"在重启前改 install.json 模拟（比如上次是装好的版本、这次是开发版）。
// 配置目录在场景的临时主目录里，按当前平台选位置，不碰真的用户配置目录。
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import type { Notification } from "@opendots/contracts";
import { masterKeyConfigDir } from "../../server/src/runtime/master-key.ts";
import { Scenario } from "../src/index.ts";
import { activeToken, browser } from "./m5-d-token-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 上次的位置：装好的版本。 */
const INSTALLED = { nodeExe: "/opt/OpenDots/node/bin/node", mcpShim: "/opt/OpenDots/app/opendots-mcp.mjs" };
/** 这次的位置：开发版（服务跑在这个 Node 上，小程序是 cli/mcp-shim-main.ts）。 */
const DEV = { nodeExe: process.execPath, mcpShim: fileURLToPath(new URL("../../server/src/cli/mcp-shim-main.ts", import.meta.url)) };

const app = { port: 0 };
const recordFile = (sc: Scenario) => join(masterKeyConfigDir({ env: sc.hostEnv, home: join(sc.root, "home") }), "install.json");
const readRecord = (sc: Scenario) => JSON.parse(readFileSync(recordFile(sc), "utf8")) as Record<string, unknown>;
/** 重启前把 install.json 改成"上次是装好的版本"。recordedAt 每次不同（真的记录也是每次记下时的时间）。 */
let runs = 0;
const lastRunWasInstalled = (sc: Scenario) => () =>
  writeFileSync(recordFile(sc), JSON.stringify({ version: 1, ...INSTALLED, recordedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, ++runs)).toISOString() }));

/** 收件箱里换了安装位置的通知（网页读的那一份）。 */
async function inbox(sc: Scenario): Promise<Notification[]> {
  const web = await browser(sc);
  const r = await web.call("GET", "/notifications?kind=install_moved");
  expect(r.status, r.text).toBe(200);
  return (r.json as { items: Notification[] }).items;
}

test("场景 168：换了安装位置：没有令牌不提醒；有生效的令牌收件箱提醒一次（文字照 spec），同一个位置不再提醒；令牌吊销了不提醒", async () => {
  s = await Scenario.create({ app });

  // 第一次启动：只记下，不提醒
  expect(readRecord(s)).toMatchObject({ version: 1, ...DEV });
  expect(await inbox(s)).toEqual([]);

  // 上次是装好的版本，没有令牌：不提醒，记下这次的
  s = await s.restart({ app, beforeStart: lastRunWasInstalled(s) });
  expect(await inbox(s)).toEqual([]);
  expect(readRecord(s)).toMatchObject(DEV);

  // 领一个令牌（外部程序用它跑 opendots-mcp）
  const web = await browser(s);
  const tok = await activeToken(web, s, "operate", "终端Claude");

  // 上次是装好的版本，有生效的令牌：收件箱里一条
  s = await s.restart({ app, beforeStart: lastRunWasInstalled(s) });
  const got = await inbox(s);
  expect(got).toHaveLength(1);
  const n = got[0]!;
  expect(n).toMatchObject({ kind: "install_moved", status: "unread", dotId: null, agentId: null });
  expect(`${n.title}，${n.body}`.startsWith("OpenDots 的安装位置变了，加进 Claude、Codex 的 opendots-mcp 命令要重新复制")).toBe(true);
  expect(n.body).toContain("令牌页");
  expect(n.body).toContain(INSTALLED.mcpShim);
  expect(n.body).toContain(DEV.mcpShim);
  expect(readRecord(s)).toMatchObject(DEV);

  // 同一个位置再启动：不再提醒
  s = await s.restart({ app });
  expect(await inbox(s)).toHaveLength(1);

  // 又从装好的版本换回来（另一次变化，上次的记录不同）：再提醒一次
  s = await s.restart({ app, beforeStart: lastRunWasInstalled(s) });
  expect(await inbox(s)).toHaveLength(2);

  // 令牌吊销了，又换了位置：不提醒
  const web2 = await browser(s);
  expect((await web2.command("POST", `/api-tokens/${tok.tokenId}/revoke`)).status).toBe(200);
  s = await s.restart({ app, beforeStart: lastRunWasInstalled(s) });
  expect(await inbox(s)).toHaveLength(2);
  expect(readRecord(s)).toMatchObject(DEV);
}, 90_000);

test("场景 168（审查 R1）：已经有生效的令牌、没有 install.json（里程碑 5 时领的）：位置不明，提醒一次；重启以后不再提醒", async () => {
  s = await Scenario.create({ app });
  const web = await browser(s);
  await activeToken(web, s, "read", "里程碑5的脚本");

  // 上次（里程碑 5）还不记 install.json
  s = await s.restart({ app, beforeStart: () => unlinkSync(recordFile(s!)) });
  const got = await inbox(s);
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({ kind: "install_moved", status: "unread" });
  expect(got[0]!.title).toBe("OpenDots 的安装位置可能变了");
  expect(got[0]!.body).toContain("opendots-mcp 命令可能要重新复制");
  expect(got[0]!.body).toContain("令牌页");
  expect(got[0]!.body).toContain(DEV.mcpShim);
  expect(readRecord(s)).toMatchObject(DEV);

  // 重启：记下了，不再提醒
  s = await s.restart({ app });
  expect(await inbox(s)).toHaveLength(1);
}, 90_000);
