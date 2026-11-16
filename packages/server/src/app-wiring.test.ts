// SPDX-License-Identifier: GPL-3.0-or-later
// app.ts 接线的两处：清除泄露等信息搜集排进写入队列的改写做完再报告完成（m2-spec 7.7）；
// 信息搜集本地读取的主目录取自平台环境（hostEnv），场景测试能给一个干净的主目录。不起服务、不联网。
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenDots, purgeLeakEverywhere } from "./app.ts";
import { openDatabase } from "./db/index.ts";
import { createLocalToolProvider } from "./info/index.ts";
import { InfoTaskFiles } from "./info/files.ts";
import { hostHomeDir } from "./runtime/env.ts";
import { ensureProjections } from "./store/index.ts";

// 只把 createLocalToolProvider 换成记录参数的包装，其余照原样（清除泄露要用真的 purgeInfoFiles、infoPurgeSettled）。
vi.mock("./info/index.ts", async (importOriginal) => {
  const m = await importOriginal<typeof import("./info/index.ts")>();
  return { ...m, createLocalToolProvider: vi.fn(m.createLocalToolProvider) };
});

const dirs: string[] = [];
function tmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const NO_VAULT = { reveal: () => null, values: () => [] };
const QUIET = { info() {}, warn() {}, error() {} };

describe("清除泄露：等信息搜集排进写入队列的改写做完再报告完成", () => {
  it("任务目录正写到一半：返回之前盘上已经换掉，不用调用方另外等", async () => {
    const root = tmp("od-app-purge-");
    const db = openDatabase(":memory:");
    ensureProjections(db);
    const leak = "APP-LEAK-97531";
    const files = new InfoTaskFiles(root, "inf_live", () => "2026-01-01T00:00:00.000Z");
    files.log({ tool: "a", params: { q: `一 ${leak}` }, resultChars: 0, durationMs: 0, outbound: true, error: null });
    await files.flush();
    files.log({ tool: "b", params: { q: `二 ${leak}` }, resultChars: 0, durationMs: 0, outbound: true, error: null });
    // appendFile 已经发出去、还没写完：这个目录的改写只能排进它的写入队列
    for (let i = 0; i < 20 && !files.busy; i++) await Promise.resolve();
    expect(files.busy).toBe(true);
    const report = await purgeLeakEverywhere(
      db,
      NO_VAULT,
      { outputsDir: join(root, "outputs"), reportsDir: join(root, "reports"), dataDir: root },
      { values: [leak], secretNames: [] },
    );
    expect(report.rewrittenFiles).toBe(1);
    // 报告完成时，排着队的改写已经做完：两行都在，泄露值都换掉了
    const text = readFileSync(join(files.dir, "log.jsonl"), "utf8");
    expect(text).not.toContain(leak);
    expect(text.split("\n").filter(Boolean)).toHaveLength(2);
    expect(text).toContain("‹secret:leaked›");
    await files.close();
    db.close();
  });
});

describe("信息搜集本地读取的主目录", () => {
  it("hostHomeDir：Windows 取 USERPROFILE，其余取 HOME；没有、为空、不是绝对路径时退回 fallback", () => {
    const fb = () => "/fallback";
    expect(hostHomeDir({ HOME: "/srv/home/u", USERPROFILE: "C:\\Users\\x" }, "linux", fb)).toBe("/srv/home/u");
    expect(hostHomeDir({ HOME: "/Users/u" }, "darwin", fb)).toBe("/Users/u");
    expect(hostHomeDir({ HOME: "/home/u", USERPROFILE: "C:\\Users\\u" }, "win32", fb)).toBe("C:\\Users\\u");
    expect(hostHomeDir({ USERPROFILE: "C:\\Users\\u" }, "linux", fb)).toBe("/fallback");
    expect(hostHomeDir({ HOME: "/home/u" }, "win32", fb)).toBe("/fallback");
    expect(hostHomeDir({}, "linux", fb)).toBe("/fallback");
    expect(hostHomeDir({ HOME: "  " }, "linux", fb)).toBe("/fallback");
    expect(hostHomeDir({ HOME: "relative/home" }, "linux", fb)).toBe("/fallback");
  });

  it("createOpenDots 把 hostEnv 里的主目录交给本地读取的工具提供者，不用开发机真的主目录", async () => {
    const root = tmp("od-app-home-");
    const home = join(root, "clean-home");
    const spy = vi.mocked(createLocalToolProvider);
    spy.mockClear();
    const app = createOpenDots({
      dataDir: join(root, "data"),
      masterKeyFile: join(root, "keys", "master.key"),
      port: null,
      hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, USERPROFILE: home },
      logger: QUIET,
      watchdog: false,
      createDriver: () => ({}) as never,
    });
    try {
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0].home).toBe(home);
    } finally {
      await app.stop();
    }
  });
});
