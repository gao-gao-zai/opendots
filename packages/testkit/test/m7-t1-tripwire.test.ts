// SPDX-License-Identifier: GPL-3.0-or-later
// 绊线（m7-spec 12.4 第 4 条、15.1）：本机的 node:fs、node:child_process 碰到服务器路径（假远端的临时 home）就抛错、记下来。
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { exec } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  clearTripwireHits,
  type FakeRemote,
  installTripwire,
  realFs,
  startFakeRemote,
  TRIPWIRE_HOOK,
  TripwireError,
  tripwireHits,
  tripwireInstalled,
  tripwirePrefixes,
  uninstallTripwire,
} from "../src/index.ts";

describe.skipIf(process.platform === "win32")("同一进程里装上", () => {
  let remote: FakeRemote;
  beforeAll(async () => {
    remote = await startFakeRemote();
    installTripwire();
  });
  afterAll(async () => {
    uninstallTripwire();
    await remote.dispose();
  });
  afterEach(() => clearTripwireHits());

  it("建假远端时临时 home 自动成为前缀，dispose 后去掉", async () => {
    expect(tripwirePrefixes()).toContain(remote.home);
    const other = await startFakeRemote();
    expect(tripwirePrefixes()).toContain(other.home);
    await other.dispose();
    expect(tripwirePrefixes()).not.toContain(other.home);
  });

  it("fs 的同步、回调、promises、具名导入、命名空间导入都拦", async () => {
    const p = join(remote.home, ".opendots-remote", "x");
    expect(() => existsSync(p)).toThrow(TripwireError);
    expect(() => fs.mkdirSync(p, { recursive: true })).toThrow(/绊线/);
    expect(() => readFileSync(p)).toThrow(TripwireError);
    await expect(stat(p)).rejects.toThrow(TripwireError);
    await expect(fs.promises.readdir(remote.home)).rejects.toThrow(TripwireError);
    expect(() => fs.readFile(p, () => {})).toThrow(TripwireError);
    // 第二个参数也看（rename、symlink、copyFile）
    expect(() => fs.copyFileSync("/etc/hostname", join(remote.home, "y"))).toThrow(TripwireError);
    expect(tripwireHits().map((h) => h.api)).toEqual([
      "fs.existsSync",
      "fs.mkdirSync",
      "fs.readFileSync",
      "fs.promises.stat",
      "fs.promises.readdir",
      "fs.readFile",
      "fs.copyFileSync",
    ]);
  });

  it("child_process：命令、参数、cwd、env 的值都看；promisify 过的 exec 照样能用", async () => {
    expect(() => spawnSync("ls", [remote.home])).toThrow(TripwireError);
    expect(() => spawnSync("true", [], { cwd: remote.home })).toThrow(TripwireError);
    expect(() => spawnSync("true", [], { env: { X: `${remote.home}/bin` } })).toThrow(TripwireError);
    await expect(promisify(exec)(`ls ${remote.home}`)).rejects.toThrow(TripwireError);
    const ok = await promisify(exec)("echo ok");
    expect(ok.stdout.trim()).toBe("ok");
    expect(tripwireHits()).toHaveLength(4);
  });

  it("挂在函数上的 fs.realpathSync.native 还在，也拦", () => {
    expect(fs.realpathSync.native("/")).toBe("/");
    expect(() => fs.realpathSync.native(remote.home)).toThrow(TripwireError);
  });

  it("win32 写法（反斜杠）的服务器路径也拦", () => {
    expect(() => existsSync(`C:${remote.home.replaceAll("/", "\\")}\\.opendots-remote`)).toThrow(TripwireError);
  });

  it("错被吞了也记得下来", () => {
    try {
      mkdirSync(join(remote.home, "swallowed"));
    } catch {
      // 产品代码可能 try/catch 掉
    }
    expect(tripwireHits()).toHaveLength(1);
    expect(tripwireHits()[0]!.value).toContain("swallowed");
  });

  it("别的路径照常；测试台用 realFs() 读写临时 home 不拦", () => {
    expect(existsSync("/")).toBe(true);
    realFs().writeFileSync(join(remote.home, "ok.txt"), "x");
    expect(remote.readFile("ok.txt")).toBe("x");
    expect(tripwireHits()).toEqual([]);
  });

  it("拆掉以后换回原函数", () => {
    uninstallTripwire();
    expect(tripwireInstalled()).toBe(false);
    expect(existsSync(join(remote.home, "ok.txt"))).toBe(true);
    installTripwire();
    expect(() => existsSync(join(remote.home, "ok.txt"))).toThrow(TripwireError);
  });
});

describe.skipIf(process.platform === "win32")("--import 钩子", () => {
  it("挂在本机进程上：前缀从 OPENDOTS_TRIPWIRE_PREFIXES 来；它起的子进程不带钩子", () => {
    const prefix = "/nonexistent/odr-remote-hooktest";
    const script = `
      import { existsSync } from "node:fs";
      import { spawnSync } from "node:child_process";
      let tripped = "";
      try { existsSync(${JSON.stringify(`${prefix}/x`)}); } catch (e) { tripped = e.name; }
      // 子进程的参数里不能直接出现前缀（那样起它就会被拦）：拼出来
      const child = spawnSync(process.execPath, ["-e", "require('node:fs').existsSync('/nonexistent/odr-remote-' + 'hooktest/y'); console.log('child-ok')"], { encoding: "utf8", env: { PATH: process.env.PATH } });
      console.log(JSON.stringify({ tripped, child: child.stdout.trim() }));
    `;
    const r = spawnSync(process.execPath, ["--import", TRIPWIRE_HOOK, "--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", OPENDOTS_TRIPWIRE_PREFIXES: prefix },
    });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout.trim())).toEqual({ tripped: "TripwireError", child: "child-ok" });
  });
});

// 12.4 第 4 条点名的四个调用点：要等对应的块把远端分支接上（P1、A1、O1），在那里各补一条用例，用上面的绊线。
describe("12.4 第 4 条的四个调用点", () => {
  it.todo("ProcessManager.spawn 的 resolveArgv、windowsJoin 不碰服务器路径（P1）");
  it.todo("监工 codexInput、externalInput 的 ensureDir、ensureAgentStateDir 不碰服务器路径（A1）");
  it.todo("Codex 驱动的 platform、windowsSandbox、gatedDriver、探测 cwd：Windows 模拟下远端 Codex 不等本机 winSandbox（A1）");
  it.todo("agentAndCwd 的 validateHostEnvironment 不在本机核对远端电脑任务（O1）");
});
