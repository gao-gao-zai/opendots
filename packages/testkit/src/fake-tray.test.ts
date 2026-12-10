// SPDX-License-Identifier: GPL-3.0-or-later
// 假托盘的端口检查：照 main.ts 的解析拦 7787（不设、空串、Number() 以后是 7787 的写法都算），而且在建临时目录之前就拦。
// G 块：FakeTrayOptions.server（换服务的 node 和入口）、TrayRun.waitForText。
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FakeTray } from "./fake-tray.ts";

const tmpKeys = process.platform === "win32" ? ["TMPDIR", "TEMP", "TMP"] : ["TMPDIR"];
const savedTmp = Object.fromEntries(tmpKeys.map((key) => [key, process.env[key]]));
let scratch: string | null = null;
afterEach(() => {
  for (const key of tmpKeys) {
    if (savedTmp[key] === undefined) delete process.env[key];
    else process.env[key] = savedTmp[key];
  }
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = null;
});

it("7787 的各种写法、空串都拒绝，拒绝时不留临时目录；0 照常", async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "od-fake-tray-port-")));
  // 只在这个文件的工作进程里改：Windows 的 os.tmpdir() 读取 TEMP/TMP。
  for (const key of tmpKeys) process.env[key] = scratch;
  for (const port of [7787, "7787", " 7787", "7787.0", "0x1e6b", ""]) {
    expect(() => new FakeTray({ port }), String(port)).toThrow(/7787/);
    expect(() => new FakeTray({ env: { OPENDOTS_PORT: String(port) } }), `env ${String(port)}`).toThrow(/7787/);
  }
  expect(readdirSync(scratch)).toEqual([]);
  const ok = new FakeTray({ port: 0 });
  expect(ok.root.startsWith(scratch)).toBe(true);
  await ok.close();
  expect(readdirSync(scratch)).toEqual([]);
});

it("server 换成别的 node 和入口（G 块对包跑冒烟）：按给的起、参数照传；waitForText 等得到 stdout、stderr 里的字", async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "od-fake-tray-server-")));
  const entry = join(scratch, "fake-server.mjs");
  // 假的"服务"：照终端模式往 stdout 打启动的一行和收到的参数，stderr 打一行，stdin 关掉就退出
  writeFileSync(
    entry,
    [
      `process.stdout.write("OpenDots 0.0.0 已启动：http://127.0.0.1:1\\n参数 " + JSON.stringify(process.argv.slice(2)) + "\\n");`,
      `process.stderr.write("假服务的 stderr\\n");`,
      `process.stdin.resume();`,
      `process.stdin.on("end", () => process.exit(0));`,
      ``,
    ].join("\n"),
  );
  const tray = new FakeTray({ root: join(scratch, "a"), server: { node: process.execPath, entry } });
  const plain = new FakeTray({ root: join(scratch, "b") });
  try {
    expect(tray.server).toEqual({ node: process.execPath, entry });
    expect(plain.server.node).toBe(process.execPath);
    expect(plain.server.entry.endsWith(join("packages", "server", "src", "main.ts"))).toBe(true);
    const run = tray.launch({ args: ["--x", "1"] });
    const m = await run.waitForText("stdout", /参数 (\[.*\])/);
    expect(JSON.parse(m[1]!)).toEqual(["--x", "1"]);
    await run.waitForText("stderr", /假服务的 stderr/);
    await expect(run.waitForText("stdout", /不会出现/, { timeoutMs: 200 })).rejects.toThrow(/不会出现/);
    run.closeStdin();
    expect((await run.waitExit()).code).toBe(0);
  } finally {
    await tray.close();
    await plain.close();
  }
});
