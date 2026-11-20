// SPDX-License-Identifier: GPL-3.0-or-later
// 换了安装位置（m6-spec 4.9 第 2 点）：<配置目录>/install.json 记上次的 nodeExe、mcpShim；变了、有生效令牌时提醒一次。
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkInstallLocation,
  INSTALL_MOVED_TEXT,
  INSTALL_MOVED_TITLE,
  installMovedNotice,
  installRecordFile,
  readInstallRecord,
  sameInstallLocation,
  type InstallLocation,
  type InstallMovedNotice,
} from "./install-record.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function configDir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "od-install-rec-")));
  dirs.push(d);
  return join(d, "config");
}

const DEV: InstallLocation = { nodeExe: "/usr/bin/node", mcpShim: "/src/opendots/packages/server/src/cli/mcp-shim-main.ts" };
const INSTALLED: InstallLocation = { nodeExe: "/opt/OpenDots/node/bin/node", mcpShim: "/opt/OpenDots/app/opendots-mcp.mjs" };

function run(dir: string, current: InstallLocation, tokens: boolean, notify?: (n: InstallMovedNotice) => Promise<void>) {
  const sent: InstallMovedNotice[] = [];
  return checkInstallLocation({
    configDir: dir,
    current,
    platform: "linux",
    now: "2026-11-21T00:00:00.000Z",
    hasActiveTokens: () => tokens,
    notify: notify ?? (async (n) => void sent.push(n)),
  }).then((outcome) => ({ outcome, sent }));
}

describe("install.json（m6-spec 4.9 第 2 点）", () => {
  it("第一次只记下不提醒；位置没变什么都不做", async () => {
    const dir = configDir();
    expect(await run(dir, DEV, true)).toEqual({ outcome: "first", sent: [] });
    expect(readInstallRecord(dir)).toEqual({ version: 1, ...DEV, recordedAt: "2026-11-21T00:00:00.000Z" });
    expect(await run(dir, DEV, true)).toEqual({ outcome: "same", sent: [] });
  });

  it("变了、有生效的令牌：提醒一次（文字照 spec），记下新位置；同一个位置不再提醒", async () => {
    const dir = configDir();
    await run(dir, DEV, true);
    const r = await run(dir, INSTALLED, true);
    expect(r.outcome).toBe("notified");
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ title: INSTALL_MOVED_TITLE, previous: DEV, current: INSTALLED });
    expect(r.sent[0]!.title).toBe("OpenDots 的安装位置变了");
    expect(r.sent[0]!.body.startsWith(`${INSTALL_MOVED_TEXT}：`)).toBe(true);
    expect(INSTALL_MOVED_TEXT).toBe("加进 Claude、Codex 的 opendots-mcp 命令要重新复制");
    expect(r.sent[0]!.body).toContain(INSTALLED.mcpShim!);
    expect(readInstallRecord(dir)).toMatchObject(INSTALLED);
    expect(await run(dir, INSTALLED, true)).toEqual({ outcome: "same", sent: [] });
  });

  it("变了、没有生效的令牌：不提醒，记下新位置（以后新领的令牌打印的就是新命令）", async () => {
    const dir = configDir();
    await run(dir, DEV, false);
    expect(await run(dir, INSTALLED, false)).toEqual({ outcome: "moved_without_tokens", sent: [] });
    expect(readInstallRecord(dir)).toMatchObject(INSTALLED);
    expect(await run(dir, INSTALLED, true)).toEqual({ outcome: "same", sent: [] });
  });

  it("提醒没发出去：不记新位置，下次启动再提醒；同一次变化的命令编号一样", async () => {
    const dir = configDir();
    await run(dir, DEV, true);
    const failed = await run(dir, INSTALLED, true, async () => {
      throw new Error("关口没开");
    });
    expect(failed.outcome).toBe("notify_failed");
    expect(readInstallRecord(dir)).toMatchObject(DEV);
    const again = await run(dir, INSTALLED, true);
    expect(again.outcome).toBe("notified");
    expect(again.sent[0]!.commandId).toBe(installMovedNotice(DEV, INSTALLED).commandId);
    expect(again.sent[0]!.commandId).toMatch(/^cmd:install-moved:[0-9a-f]{16}$/);
    expect(installMovedNotice(INSTALLED, DEV).commandId).not.toBe(again.sent[0]!.commandId);
  });

  it("内容认不出来的 install.json 当没有（不挡启动，只记下这次的）", async () => {
    const dir = configDir();
    await run(dir, DEV, true);
    writeFileSync(installRecordFile(dir), "{oops");
    expect(await run(dir, INSTALLED, true)).toEqual({ outcome: "first", sent: [] });
    expect(JSON.parse(readFileSync(installRecordFile(dir), "utf8"))).toMatchObject(INSTALLED);
  });

  it("Windows 上路径不分大小写；小程序找不到（null）也算一种位置", () => {
    const a = { nodeExe: "C:\\Users\\U\\AppData\\Local\\Programs\\OpenDots\\node\\node.exe", mcpShim: "C:\\Users\\U\\AppData\\Local\\Programs\\OpenDots\\app\\opendots-mcp.mjs" };
    const b = { nodeExe: a.nodeExe.toLowerCase(), mcpShim: a.mcpShim.toUpperCase() };
    expect(sameInstallLocation(a, b, "win32")).toBe(true);
    expect(sameInstallLocation(a, b, "linux")).toBe(false);
    expect(sameInstallLocation({ ...a, mcpShim: null }, a, "win32")).toBe(false);
    expect(sameInstallLocation({ ...a, mcpShim: null }, { ...b, mcpShim: null }, "win32")).toBe(true);
  });
});
