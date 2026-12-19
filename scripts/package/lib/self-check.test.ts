// SPDX-License-Identifier: GPL-3.0-or-later
// 第 7 步的自检（m6-spec 3.2 第 7 步）：`node app/server.mjs --version` 的 stdout 恰好是 `<版本号>\n`、退出码 0 才算过；
// 只在构建机自己的平台上跑。假的 server.mjs 是临时目录里的小脚本，用跑测试的 node 跑。
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundledNode, checkServerVersion, checkWindowsSandboxVersionOutput, isNativeTarget } from "./self-check.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeServer(code: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "od-selfcheck-")));
  dirs.push(d);
  const f = join(d, "server.mjs");
  writeFileSync(f, code);
  return f;
}

const check = (serverMjs: string, timeoutMs?: number) => checkServerVersion({ node: process.execPath, serverMjs, expected: "0.1.0", timeoutMs });

describe("node app/server.mjs --version（3.2 第 7 步）", () => {
  it("恰好一行版本号、退出码 0：过；子进程拿到的是临时目录和端口 0", async () => {
    const f = fakeServer(`
      if (process.argv[2] !== "--version") process.exit(9);
      const e = process.env;
      if (e.OPENDOTS_PORT !== "0" || !e.OPENDOTS_DATA_DIR || !e.HOME.includes("od-build-version-") || !e.XDG_CONFIG_HOME.startsWith(e.HOME)) process.exit(8);
      process.stdout.write("0.1.0\\n");
    `);
    await expect(check(f)).resolves.toBeUndefined();
  });

  it.each([
    ["没有换行", `process.stdout.write("0.1.0")`, /应该恰好是/],
    ["版本号不对", `process.stdout.write("0.2.0\\n")`, /"0\.2\.0\\n"/],
    ["多了一行", `process.stdout.write("0.1.0\\nlistening\\n")`, /应该恰好是/],
    ["前面有别的", `process.stdout.write("v0.1.0\\n")`, /应该恰好是/],
    ["退出码不是 0", `process.stdout.write("0.1.0\\n"); process.exit(1)`, /退出码是 1/],
    ["不认 --version、一直跑", `setInterval(() => {}, 1000)`, /没有退出/],
    ["建了数据目录", `require("node:fs").mkdirSync(process.env.OPENDOTS_DATA_DIR); process.stdout.write("0.1.0\\n")`, /建了数据目录/],
  ])("%s：构建失败", async (_what, code, msg) => {
    const f = fakeServer(code.includes("require(") ? `import { createRequire } from "node:module"; const require = createRequire(import.meta.url); ${code}` : code);
    await expect(check(f, 2_000)).rejects.toThrow(msg);
  });
});

describe("只在构建机自己的平台上跑", () => {
  it("Windows 沙箱 helper 必须准确报告当前协议版本，不能接受额外输出或其他版本", () => {
    expect(() => checkWindowsSandboxVersionOutput("ODSANDBOX 2\r\n", 2)).not.toThrow();
    for (const bad of ["ODSANDBOX 1\n", "ODSANDBOX 2", "ODSANDBOX 2\nextra\n", "2\n"]) {
      expect(() => checkWindowsSandboxVersionOutput(bad, 2)).toThrow(/协议版本不匹配/);
    }
    expect(() => checkWindowsSandboxVersionOutput("ODSANDBOX 2\n", 1)).toThrow(/协议版本不匹配/);
  });
  it("linux-x64 只在 Linux x64 上、win-x64 只在 Windows x64 上", () => {
    expect(isNativeTarget("linux-x64", "linux", "x64")).toBe(true);
    expect(isNativeTarget("linux-x64", "win32", "x64")).toBe(false);
    expect(isNativeTarget("linux-x64", "linux", "arm64")).toBe(false);
    expect(isNativeTarget("win-x64", "win32", "x64")).toBe(true);
    expect(isNativeTarget("win-x64", "linux", "x64")).toBe(false);
    expect(isNativeTarget("win-x64", "darwin", "x64")).toBe(false);
  });

  it("附带的 node 的位置", () => {
    expect(bundledNode("/r/OpenDots", "linux-x64")).toBe(join("/r/OpenDots", "node", "bin", "node"));
    expect(bundledNode("/r/OpenDots", "win-x64")).toBe(join("/r/OpenDots", "node", "node.exe"));
  });
});
