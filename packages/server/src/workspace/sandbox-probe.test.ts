// SPDX-License-Identifier: GPL-3.0-or-later
// 沙箱就绪检查（D-165）：探测命令、输出解析、mxc/elevated 的选择；Linux 上用真的 codex sandbox 跑一遍（不调模型）。
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTestEnv } from "../git/test-helpers.ts";
import type { TestEnv } from "../git/test-helpers.ts";
import { localProcessManager } from "./process.ts";
import { parseProbeOutput, probeSandbox, sandboxProbeCommand, selectWindowsSandbox, type ElevatedPreflight, type SandboxProbeInput, type SandboxProbeOutcome } from "./sandbox-probe.ts";

function hasCodex(): boolean {
  try {
    execFileSync("codex", ["sandbox", "--help"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("探测命令", () => {
  it("sh 版：四项各打印一行，路径用单引号", () => {
    const cmd = sandboxProbeCommand("linux", { deniedFile: "/d/it's.key", port: 4321, node: "/usr/bin/node" });
    expect(cmd.split("\n")).toHaveLength(4);
    expect(cmd).toContain(`cat '/d/it'\\''s.key' > /dev/null`);
    expect(cmd).toContain(`'/usr/bin/node' -e`);
    expect(cmd).toContain("connect(4321");
    expect(cmd).toContain("./.git/opendots-probe");
  });

  it("PowerShell 版：Windows 的路径写法，单引号转义成两个", () => {
    const cmd = sandboxProbeCommand("win32", { deniedFile: "C:\\Users\\o'k\\.opendots\\master.key", port: 4321, node: "node.exe" });
    expect(cmd.split("\n")).toHaveLength(4);
    expect(cmd).toContain("-LiteralPath '.\\.git\\opendots-probe'");
    expect(cmd).toContain("Get-Content -LiteralPath 'C:\\Users\\o''k\\.opendots\\master.key'");
    expect(cmd).toContain("ConnectAsync('127.0.0.1', 4321)");
    expect(cmd).not.toContain("node.exe");
  });

  it("解析输出：只认 OPENDOTS_PROBE 开头的行，其余输出（报错）忽略", () => {
    const text = "sh: 1: cannot create ./.git/x: Read-only file system\nOPENDOTS_PROBE write_workspace ok\r\nOPENDOTS_PROBE write_git ok\nOPENDOTS_PROBE network fail\nOPENDOTS_PROBE bogus ok\n";
    expect(parseProbeOutput(text)).toEqual({ write_workspace: "ok", write_git: "ok", network: "fail" });
  });
});

describe("selectWindowsSandbox", () => {
  const fake = (results: Record<string, SandboxProbeOutcome | Error>, readiness: string | null | Error = "ready", prepare: Error | null = null) => {
    const calls: string[] = [];
    const probe = async (impl: "mxc" | "elevated") => {
      calls.push(impl);
      const r = results[impl]!;
      if (r instanceof Error) throw r;
      return r;
    };
    const elevated: ElevatedPreflight = {
      readiness: async () => {
        calls.push("readiness");
        if (readiness instanceof Error) throw readiness;
        return readiness;
      },
      prepare: () => {
        calls.push("prepare");
        if (prepare) throw prepare;
      },
    };
    return { calls, probe, elevated };
  };
  const OK = { ok: true, message: null };
  const BAD = (m: string) => ({ ok: false, message: m });

  it("auto：mxc 通过就用 mxc，不再检查 elevated（也不读它的 readiness）", async () => {
    const f = fake({ mxc: OK, elevated: OK });
    expect(await selectWindowsSandbox("auto", f.probe, f.elevated)).toEqual({ effective: "mxc", probeOk: true, probeMessage: null });
    expect(f.calls).toEqual(["mxc"]);
  });

  it("auto：mxc 不通过时先读 elevated 的 readiness、建好拒绝读取的文件，再检查 elevated", async () => {
    const f = fake({ mxc: BAD("mxc 的就绪检查没通过：超时"), elevated: OK });
    expect(await selectWindowsSandbox("auto", f.probe, f.elevated)).toEqual({
      effective: "elevated",
      probeOk: true,
      probeMessage: "mxc 不可用，改用 elevated（mxc 的就绪检查没通过：超时）",
      elevatedReadiness: "ready",
    });
    expect(f.calls).toEqual(["mxc", "readiness", "prepare", "elevated"]);
  });

  it("auto：都不通过（或者出错）就不选，说清楚", async () => {
    const f = fake({ mxc: new Error("炸了"), elevated: BAD("elevated 的就绪检查没通过：写不了工作区") });
    const r = await selectWindowsSandbox("auto", f.probe, f.elevated);
    expect(r).toMatchObject({ effective: null, probeOk: false });
    expect(r.probeMessage).toContain("mxc 和 elevated 都没通过就绪检查");
    expect(r.probeMessage).toContain("mxc 的就绪检查出错：炸了");
    expect(r.probeMessage).toContain("elevated 的就绪检查没通过：写不了工作区");
  });

  it("指定了实现就只检查它；不通过就不选", async () => {
    const a = fake({ mxc: OK, elevated: OK });
    expect(await selectWindowsSandbox("elevated", a.probe, a.elevated)).toEqual({ effective: "elevated", probeOk: true, probeMessage: null, elevatedReadiness: "ready" });
    expect(a.calls).toEqual(["readiness", "prepare", "elevated"]);
    const b = fake({ mxc: BAD("mxc 的就绪检查没通过：能写 .git"), elevated: OK });
    expect(await selectWindowsSandbox("mxc", b.probe, b.elevated)).toEqual({ effective: null, probeOk: false, probeMessage: "mxc 的就绪检查没通过：能写 .git" });
    expect(b.calls).toEqual(["mxc"]);
  });

  it("elevated 没就绪（notConfigured、updateRequired）：不跑 codex sandbox（免得 Codex 自己弹 UAC），提示初始化", async () => {
    for (const mode of ["auto", "elevated"] as const) {
      for (const readiness of ["notConfigured", "updateRequired", null]) {
        const f = fake({ mxc: BAD("mxc 的就绪检查没通过：超时"), elevated: OK }, readiness);
        const r = await selectWindowsSandbox(mode, f.probe, f.elevated);
        expect(f.calls).not.toContain("elevated");
        expect(f.calls).not.toContain("prepare");
        expect(r).toMatchObject({ effective: null, probeOk: false, elevatedReadiness: readiness });
        expect(r.probeMessage).toContain(`elevated 还没初始化（readiness 是 ${readiness ?? "未知"}）`);
        expect(r.probeMessage).toContain("初始化 Windows 沙箱");
      }
    }
  });

  it("读不到 elevated 的 readiness：同样不跑", async () => {
    const f = fake({ mxc: OK, elevated: OK }, new Error("读不到 elevated 的 Windows 沙箱状态：超时"));
    const r = await selectWindowsSandbox("elevated", f.probe, f.elevated);
    expect(f.calls).toEqual(["readiness"]);
    expect(r).toMatchObject({ effective: null, probeOk: false, elevatedReadiness: null });
    expect(r.probeMessage).toContain("读不到 elevated 的 Windows 沙箱状态：超时");
  });

  it("拒绝读取的文件建不了：不带着缺口跑 elevated", async () => {
    const f = fake({ mxc: BAD("mxc 的就绪检查没通过：超时"), elevated: OK }, "ready", new Error("没能先建好拒绝读取的文件：C:\\Users\\u\\.npmrc 不是文件"));
    const r = await selectWindowsSandbox("auto", f.probe, f.elevated);
    expect(f.calls).toEqual(["mxc", "readiness", "prepare"]);
    expect(r).toMatchObject({ effective: null, probeOk: false });
    expect(r.probeMessage).toContain(".npmrc 不是文件");
  });
});

describe("probeSandbox 的前提", () => {
  let env: TestEnv;
  beforeEach(() => (env = makeTestEnv("od-sbxprobe-")));
  afterEach(() => env.cleanup());

  it("拒绝读取的文件不存在或者不在列表里：直接不通过，不启动 codex", async () => {
    const base = { platform: "linux" as const, impl: null, processes: localProcessManager(), git: env.git, workDir: path.join(env.dir, "w"), outputFile: path.join(env.dir, "o.log") };
    const missing = path.join(env.dir, "nope.key");
    expect(await probeSandbox({ ...base, denyRead: [missing], deniedFile: missing })).toEqual({ ok: false, message: `沙箱 的就绪检查没通过：用来检查拒绝读取的文件不存在：${missing}` });
    const f = path.join(env.dir, "a.key");
    writeFileSync(f, "x");
    expect((await probeSandbox({ ...base, impl: "mxc", denyRead: [], deniedFile: f })).message).toBe(`mxc 的就绪检查没通过：${f} 不在拒绝读取列表里`);
    expect(existsSync(base.outputFile)).toBe(false);
  });
});

describe.skipIf(!hasCodex())("probeSandbox（真实 codex sandbox）", () => {
  let env: TestEnv;
  let input: SandboxProbeInput;
  beforeEach(() => {
    env = makeTestEnv("od-sbxprobe-");
    const secret = path.join(env.dir, "master.key");
    writeFileSync(secret, "TOPSECRET");
    input = {
      platform: "linux",
      impl: null,
      processes: localProcessManager(),
      git: env.git,
      workDir: path.join(env.dir, "data", "tmp", "runs", "probe"),
      denyRead: [secret, path.join(env.dir, "outputs")],
      deniedFile: secret,
      outputFile: path.join(env.dir, "outputs", "probe.log"),
      hostEnv: process.env,
    };
  });
  afterEach(() => env.cleanup());

  it("正常的沙箱：四项都通过，临时工作区跑完删掉", async () => {
    const r = await probeSandbox(input);
    expect(r).toEqual({ ok: true, message: null });
    expect(existsSync(input.workDir)).toBe(false);
  });

  it("联网跑：能发现断网没生效", async () => {
    const r = await probeSandbox({ ...input, network: true });
    expect(r).toEqual({ ok: false, message: "沙箱 的就绪检查没通过：断网时还能连上网络" });
  });

  it("codex 起不来：说明原因", async () => {
    const r = await probeSandbox({ ...input, codexBinary: path.join(env.dir, "no-such-codex") });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^沙箱 的就绪检查没通过：(启动 codex sandbox 失败|探测命令没有输出结果)/);
    expect(existsSync(input.workDir)).toBe(false);
  });
});
