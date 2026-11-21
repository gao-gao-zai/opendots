// SPDX-License-Identifier: GPL-3.0-or-later
// Linux 启动脚本（lib/launcher.ts）：在临时目录搭一个假包（node/bin/node 指向当前的 node，app/server.mjs 打一行），
// 直接跑、经符号链接跑、经两层符号链接跑、目录名带空格，都要找到附带的 Node、参数原样传过去、退出码 0。
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { linuxLauncher } from "./launcher.ts";

const posix = process.platform !== "win32";

describe.runIf(posix)("Linux 启动脚本", () => {
  let tmp = "";
  let top = "";

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "opendots-launcher-"));
    top = join(tmp, "安装 目录", "opendots-0.1.0-linux-x64");
    mkdirSync(join(top, "node", "bin"), { recursive: true });
    mkdirSync(join(top, "app"));
    symlinkSync(process.execPath, join(top, "node", "bin", "node"));
    writeFileSync(join(top, "app", "server.mjs"), 'console.log(`server ${JSON.stringify(process.argv.slice(2))}`);\n');
    writeFileSync(join(top, "opendots"), linuxLauncher("0.1.0"));
    chmodSync(join(top, "opendots"), 0o755);
    mkdirSync(join(tmp, "bin"));
    mkdirSync(join(tmp, "bin2"));
    symlinkSync(join(top, "opendots"), join(tmp, "bin", "opendots"));
    // 两层：bin2/od → bin/opendots → 安装目录的 opendots（相对链接）
    symlinkSync(join("..", "bin", "opendots"), join(tmp, "bin2", "od"));
  });

  afterAll(() => {
    if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
  });

  const runIt = (cmd: string, cwd?: string) => spawnSync(cmd, ["a", "b c", "--port=1"], { encoding: "utf8", timeout: 20_000, ...(cwd ? { cwd } : {}) });

  it("直接跑", () => {
    const r = runIt(join(top, "opendots"));
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe('server ["a","b c","--port=1"]\n');
    expect(r.status).toBe(0);
  });

  it("经符号链接跑（改之前按链接的位置找 node，退出码 127）", () => {
    const r = runIt(join(tmp, "bin", "opendots"));
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe('server ["a","b c","--port=1"]\n');
    expect(r.status).toBe(0);
  });

  it("经两层相对的符号链接、从别的目录用相对路径跑", () => {
    const r = runIt("./od", join(tmp, "bin2"));
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe('server ["a","b c","--port=1"]\n');
    expect(r.status).toBe(0);
  });

  it("服务的退出码原样传出来", () => {
    writeFileSync(join(top, "app", "server.mjs"), "process.exit(7);\n");
    try {
      expect(runIt(join(tmp, "bin", "opendots")).status).toBe(7);
    } finally {
      writeFileSync(join(top, "app", "server.mjs"), 'console.log(`server ${JSON.stringify(process.argv.slice(2))}`);\n');
    }
  });
});
