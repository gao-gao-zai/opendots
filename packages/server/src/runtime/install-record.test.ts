// SPDX-License-Identifier: GPL-3.0-or-later
// 换了安装位置（m6-spec 4.9 第 2 点）：<配置目录>/install.json 记上次的 nodeExe、mcpShim；变了（或者没有记录）、有生效令牌时提醒一次。
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkInstallLocation,
  INSTALL_MOVED_TEXT,
  INSTALL_MOVED_TITLE,
  INSTALL_UNKNOWN_TITLE,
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

let tick = 0;
function run(dir: string, current: InstallLocation, tokens: boolean, notify?: (n: InstallMovedNotice) => Promise<void>) {
  const sent: InstallMovedNotice[] = [];
  // 每次启动的时间不一样（recordedAt 进命令编号）
  tick += 1;
  return checkInstallLocation({
    configDir: dir,
    current,
    platform: "linux",
    now: new Date(Date.UTC(2026, 10, 21, 0, 0, tick)).toISOString(),
    hasActiveTokens: () => tokens,
    notify: notify ?? (async (n) => void sent.push(n)),
  }).then((outcome) => ({ outcome, sent }));
}

describe("install.json（m6-spec 4.9 第 2 点）", () => {
  it("没有记录、也没有令牌（全新安装第一次）：只记下不提醒；位置没变什么都不做", async () => {
    const dir = configDir();
    expect(await run(dir, DEV, false)).toEqual({ outcome: "first", sent: [] });
    expect(readInstallRecord(dir)).toEqual({ version: 1, ...DEV, recordedAt: expect.stringMatching(/^2026-11-21T/) });
    expect(await run(dir, DEV, true)).toEqual({ outcome: "same", sent: [] });
  });

  it("没有记录、但已经有生效的令牌（审查 R1）：位置不明，提醒一次，成功了再记下；之后同一个位置不再提醒", async () => {
    const dir = configDir();
    const r = await run(dir, INSTALLED, true);
    expect(r.outcome).toBe("unknown_notified");
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ title: INSTALL_UNKNOWN_TITLE, previous: null, current: INSTALLED });
    expect(r.sent[0]!.body).toContain("opendots-mcp 命令可能要重新复制");
    expect(r.sent[0]!.body).toContain("令牌页");
    expect(r.sent[0]!.body).toContain(INSTALLED.mcpShim!);
    expect(readInstallRecord(dir)).toMatchObject(INSTALLED);
    expect(await run(dir, INSTALLED, true)).toEqual({ outcome: "same", sent: [] });
  });

  it("没有记录、有令牌，提醒没发出去：不记，下次启动再提醒，命令编号一样", async () => {
    const dir = configDir();
    const tried: InstallMovedNotice[] = [];
    const failed = await run(dir, INSTALLED, true, async (n) => {
      tried.push(n);
      throw new Error("关口没开");
    });
    expect(failed.outcome).toBe("notify_failed");
    expect(readInstallRecord(dir)).toBeNull();
    const again = await run(dir, INSTALLED, true);
    expect(again.outcome).toBe("unknown_notified");
    expect(again.sent[0]!.commandId).toBe(tried[0]!.commandId);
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

  it("提交了、没来得及记 install.json 就崩溃：下次启动再提交是同一个命令编号（回执去重只算一次）", async () => {
    const dir = configDir();
    await run(dir, DEV, true);
    const before = readInstallRecord(dir);
    const crashed: InstallMovedNotice[] = [];
    // 通知提交出去了，之后进程没了：这里用 notify 抛错模拟"没走到记 install.json 那一步"
    const failed = await run(dir, INSTALLED, true, async (n) => {
      crashed.push(n);
      throw new Error("模拟崩溃");
    });
    expect(failed.outcome).toBe("notify_failed");
    expect(readInstallRecord(dir)).toEqual(before);
    const again = await run(dir, INSTALLED, true);
    expect(again.outcome).toBe("notified");
    expect(again.sent[0]!.commandId).toBe(crashed[0]!.commandId);
    expect(again.sent[0]!.commandId).toBe(installMovedNotice(before, INSTALLED).commandId);
    expect(again.sent[0]!.commandId).toMatch(/^cmd:install-moved:[0-9a-f]{16}$/);
  });

  it("来回换（A→B→A→B，审查 R2）：每一次变化的命令编号都不一样，第二次 A→B 照常提醒", async () => {
    const dir = configDir();
    await run(dir, DEV, true);
    const ids: string[] = [];
    for (const loc of [INSTALLED, DEV, INSTALLED]) {
      const r = await run(dir, loc, true);
      expect(r.outcome).toBe("notified");
      ids.push(r.sent[0]!.commandId);
    }
    expect(new Set(ids).size).toBe(3);
    // 编号带上次记录的 recordedAt：同样的两个位置、不同的记录，编号不同；没有记录时用固定标记
    const rec = (recordedAt: string) => ({ version: 1 as const, ...DEV, recordedAt });
    expect(installMovedNotice(rec("2026-11-01T00:00:00.000Z"), INSTALLED).commandId).not.toBe(installMovedNotice(rec("2026-11-02T00:00:00.000Z"), INSTALLED).commandId);
    expect(installMovedNotice(rec("2026-11-01T00:00:00.000Z"), INSTALLED).commandId).toBe(installMovedNotice(rec("2026-11-01T00:00:00.000Z"), INSTALLED).commandId);
    expect(installMovedNotice(null, INSTALLED).commandId).toBe(installMovedNotice(null, INSTALLED).commandId);
    expect(installMovedNotice(null, INSTALLED).commandId).not.toBe(installMovedNotice(null, DEV).commandId);
  });

  it("内容认不出来的 install.json 当没有记录：没有令牌只记下；有令牌按位置不明提醒", async () => {
    const dir = configDir();
    await run(dir, DEV, true);
    writeFileSync(installRecordFile(dir), "{oops");
    expect(await run(dir, INSTALLED, false)).toEqual({ outcome: "first", sent: [] });
    expect(JSON.parse(readFileSync(installRecordFile(dir), "utf8"))).toMatchObject(INSTALLED);
    writeFileSync(installRecordFile(dir), "{oops");
    const r = await run(dir, INSTALLED, true);
    expect(r.outcome).toBe("unknown_notified");
    expect(r.sent[0]!.previous).toBeNull();
    expect(readInstallRecord(dir)).toMatchObject(INSTALLED);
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
