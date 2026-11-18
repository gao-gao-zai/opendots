// SPDX-License-Identifier: GPL-3.0-or-later
// 安装 Claude Agent SDK（m4-spec 5.2）：npm 用假的，不连网。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRuntime } from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeInstallArgs, claudeSdkEntry, findClaudeSdk, installClaudeSdk, type ClaudeSpawnInstall } from "./claude-install.ts";

let dataDir: string;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "od-claude-install-"));
});
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function runtime(executable: string | null = null): AgentRuntime {
  return AgentRuntime.parse({
    id: "rt:claude",
    kind: "claude",
    name: "claude",
    source: "builtin",
    enabled: false,
    accountId: "acc:claude",
    claude: { auth: "api_key", configDir: null, executable },
    status: { state: "not_installed" },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  });
}

/** 假 npm：在 --prefix 下摆出装好的样子。 */
function fakeNpm(opts: { code?: number; version?: string; bundled?: boolean; stderr?: string } = {}) {
  const calls: { command: string; args: readonly string[]; cwd: string; timeoutMs?: number }[] = [];
  const spawnInstall: ClaudeSpawnInstall = async (command, args, o) => {
    calls.push({ command, args, cwd: o.cwd, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
    if ((opts.code ?? 0) !== 0) return { code: opts.code ?? 1, stdout: "", stderr: opts.stderr ?? "npm ERR! network ECONNRESET" };
    const prefix = args[args.indexOf("--prefix") + 1]!;
    const pkg = path.join(prefix, "node_modules", "@anthropic-ai", "claude-agent-sdk");
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: opts.version ?? "0.3.326" }));
    fs.writeFileSync(path.join(pkg, "sdk.mjs"), "");
    if (opts.bundled ?? true) {
      const native = path.join(prefix, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`);
      fs.mkdirSync(native, { recursive: true });
      fs.writeFileSync(path.join(native, process.platform === "win32" ? "claude.exe" : "claude"), "");
    }
    return { code: 0, stdout: "added 12 packages\n", stderr: "" };
  };
  return { calls, spawnInstall };
}

describe("installClaudeSdk", () => {
  it("装到 <数据目录>/claude-sdk/<版本>/，版本锁定，参数照 5.2；返回入口文件", async () => {
    const npm = fakeNpm();
    const logs: string[] = [];
    const r = await installClaudeSdk(runtime(), { dataDir, npm: { command: "/usr/bin/node", args: ["/usr/lib/npm-cli.js"] }, spawnInstall: npm.spawnInstall, log: (l) => logs.push(l) });
    const prefix = path.join(dataDir, "claude-sdk", "0.3.326");
    expect(r).toEqual({ ok: true, message: "已安装 Claude Agent SDK 0.3.326", sdkEntry: path.join(prefix, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs") });
    expect(npm.calls).toHaveLength(1);
    expect(npm.calls[0]!.command).toBe("/usr/bin/node");
    // 先装进暂存目录，装好再换到正式位置；暂存目录不留。
    const staging = npm.calls[0]!.cwd;
    expect(path.dirname(staging)).toBe(path.join(dataDir, "claude-sdk"));
    expect(path.basename(staging)).toMatch(/^\.staging-0\.3\.326-[0-9a-f]{8}$/);
    expect(fs.readdirSync(path.join(dataDir, "claude-sdk"))).toEqual(["0.3.326"]);
    expect(npm.calls[0]!.args).toEqual([
      "/usr/lib/npm-cli.js",
      "install",
      "--prefix",
      staging,
      "@anthropic-ai/claude-agent-sdk@0.3.326",
      "@anthropic-ai/sdk@1.9.0",
      "@modelcontextprotocol/sdk@1.32.2",
      "zod@4.6.7",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--fetch-retries",
      "5",
      "--fetch-timeout",
      "600000",
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(prefix, "package.json"), "utf8"))).toMatchObject({ private: true });
    expect(logs).toContain("added 12 packages");
    expect(logs[0]).toContain("Anthropic 商业条款");
    expect(findClaudeSdk(dataDir)).toBe(r.sdkEntry);
  });

  it("条目用自己的 claude 时加 --omit=optional，不要求 SDK 自带的程序", async () => {
    const npm = fakeNpm({ bundled: false });
    const r = await installClaudeSdk(runtime("/opt/claude"), { dataDir, npm: { command: "npm", args: [] }, spawnInstall: npm.spawnInstall, log: () => {} });
    expect(r.ok).toBe(true);
    expect(r.message).toBe("已安装 Claude Agent SDK 0.3.326");
    expect(npm.calls[0]!.args[npm.calls[0]!.args.length - 1]).toBe("--omit=optional");
    expect(claudeInstallArgs("/p", false)).not.toContain("--omit=optional");
  });

  it("自带的 claude 没装上：装好了，但提示会在 PATH 里找", async () => {
    const npm = fakeNpm({ bundled: false });
    const r = await installClaudeSdk(runtime(), { dataDir, npm: { command: "npm", args: [] }, spawnInstall: npm.spawnInstall, log: () => {} });
    expect(r.ok).toBe(true);
    expect(r.message).toContain("PATH 里找 claude");
  });

  it("npm 失败：带回输出原文，提示可以改代理重试；没有入口", async () => {
    const npm = fakeNpm({ code: 1, stderr: "npm ERR! code ECONNRESET\nnpm ERR! network socket disconnected before secure TLS connection" });
    const r = await installClaudeSdk(runtime(), { dataDir, npm: { command: "npm", args: [] }, spawnInstall: npm.spawnInstall, log: () => {} });
    expect(r.ok).toBe(false);
    expect(r.sdkEntry).toBeUndefined();
    expect(r.message).toContain("npm 退出码 1");
    expect(r.message).toContain("改代理设置");
    expect(r.message).toContain("secure TLS connection");
    expect(findClaudeSdk(dataDir)).toBeNull();
    // 失败不留下正式目录，也不留暂存目录。
    expect(fs.readdirSync(path.join(dataDir, "claude-sdk"))).toEqual([]);
  });

  it("同一个版本一次只装一份：第二份直接拒绝；装完了可以再装（重装换掉原来的）", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const npm = fakeNpm();
    const slow: ClaudeSpawnInstall = async (c, a, o) => {
      await gate;
      return npm.spawnInstall(c, a, o);
    };
    const deps = { dataDir, npm: { command: "npm", args: [] }, spawnInstall: slow, log: () => {} };
    const first = installClaudeSdk(runtime(), deps);
    const second = await installClaudeSdk(runtime(), deps);
    expect(second).toEqual({ ok: false, message: "Claude Agent SDK 0.3.326 正在安装，等这次装完再试" });
    release();
    expect((await first).ok).toBe(true);
    expect(npm.calls).toHaveLength(1);

    const prefix = path.join(dataDir, "claude-sdk", "0.3.326");
    fs.writeFileSync(path.join(prefix, "stale.txt"), "旧的");
    const again = await installClaudeSdk(runtime(), deps);
    expect(again.ok).toBe(true);
    expect(fs.existsSync(path.join(prefix, "stale.txt"))).toBe(false);
    expect(fs.readdirSync(path.join(dataDir, "claude-sdk"))).toEqual(["0.3.326"]);
  });

  it("npm 说成功但版本不对 / 跑不了 npm → 失败", async () => {
    const wrong = await installClaudeSdk(runtime(), { dataDir, npm: { command: "npm", args: [] }, spawnInstall: fakeNpm({ version: "0.4.0" }).spawnInstall, log: () => {} });
    expect(wrong.ok).toBe(false);
    expect(wrong.message).toContain("0.4.0");
    const boom = await installClaudeSdk(runtime(), {
      dataDir,
      npm: { command: "npm", args: [] },
      spawnInstall: () => Promise.reject(new Error("spawn npm ENOENT")),
      log: () => {},
    });
    expect(boom).toEqual({ ok: false, message: "跑不了 npm：spawn npm ENOENT" });
  });

  it("开装前清掉这个版本上次崩溃留下的暂存、旧目录；别的版本和正式目录不碰；正式目录没了而旧目录完整时先挪回来", async () => {
    const root = path.join(dataDir, "claude-sdk");
    const keep = [".staging-0.3.400-0123abcd", "0.3.1", ".cache"];
    for (const n of [".staging-0.3.326-deadbeef", ".old-0.3.326-0badf00d", ...keep]) fs.mkdirSync(path.join(root, n, "x"), { recursive: true });
    // 换到一半崩了：正式目录不在，完整的一份在 .old-… 里。
    const old = path.join(root, ".old-0.3.326-feedface");
    const oldEntry = path.join(old, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
    fs.mkdirSync(path.dirname(oldEntry), { recursive: true });
    fs.writeFileSync(oldEntry, "");
    fs.writeFileSync(path.join(old, "marker.txt"), "旧的那份");
    let seenBack = false;
    const npm = fakeNpm({ code: 1 });
    const spy: ClaudeSpawnInstall = (c, a, o) => {
      seenBack = fs.existsSync(path.join(root, "0.3.326", "marker.txt"));
      return npm.spawnInstall(c, a, o);
    };
    const logs: string[] = [];
    const r = await installClaudeSdk(runtime(), { dataDir, npm: { command: "npm", args: [] }, spawnInstall: spy, log: (l) => logs.push(l) });
    // 这次 npm 失败了，挪回来的那份还在。
    expect(r.ok).toBe(false);
    expect(seenBack).toBe(true);
    expect(findClaudeSdk(dataDir)).toBe(claudeSdkEntry(dataDir));
    expect(fs.readdirSync(root).sort()).toEqual([...keep, "0.3.326"].sort());
    expect(logs.some((l) => l.includes(".staging-0.3.326-deadbeef"))).toBe(true);
  });

  it("findClaudeSdk 取装好的版本号最大的一份；不认暂存目录和换下来的旧目录", () => {
    expect(findClaudeSdk(dataDir)).toBeNull();
    for (const v of [".staging-9.9.9-abcd1234", ".old-9.9.8-abcd1234"]) {
      const e = claudeSdkEntry(dataDir, v);
      fs.mkdirSync(path.dirname(e), { recursive: true });
      fs.writeFileSync(e, "");
    }
    expect(findClaudeSdk(dataDir)).toBeNull();
    for (const v of ["0.3.326", "0.3.1000", "0.4.0"]) {
      const e = claudeSdkEntry(dataDir, v);
      if (v === "0.4.0") {
        fs.mkdirSync(path.join(dataDir, "claude-sdk", v), { recursive: true }); // 装了一半，没有入口
        continue;
      }
      fs.mkdirSync(path.dirname(e), { recursive: true });
      fs.writeFileSync(e, "");
    }
    expect(findClaudeSdk(dataDir)).toBe(claudeSdkEntry(dataDir, "0.3.1000"));
  });
});
