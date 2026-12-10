// SPDX-License-Identifier: GPL-3.0-or-later
// 检测（m4-spec 7.2、4.8）：协议版本、能力、dsh 的版本和模型列表；临时目录用完删掉；不调模型。
import { relative, sep } from "node:path";
import { readdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAcpDriver } from "./driver.ts";
import { compareVersions, dshVersionMessage, probeAcpRuntime, UNTESTED_AGENT_MESSAGE } from "./probe.ts";
import { FakeAcpAgent, FakeAcpProcesses, fakeProbeSpawn } from "./testing/fake-agent.ts";
import { dshRuntime, genericRuntime, tempDir } from "./testing/harness.ts";

let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ dir, cleanup } = await tempDir("acp-probe-test-"));
});
afterEach(async () => {
  await cleanup();
});

const probeEnv = { PATH: "/usr/bin:/bin", HOME: "/home/someone", TMPDIR: "/should/not/pass" };

describe("dsh 的检测（m4-spec 4.8）", () => {
  it("dsh --version 读版本；临时 DSH_HOME 里开一个会话读模型列表，读完关掉、删掉临时目录；不给真密钥", async () => {
    const spawn = fakeProbeSpawn();
    const r = await probeAcpRuntime({ runtime: dshRuntime(), tmpRoot: dir, probeSpawn: spawn, probeEnv, nodePath: "/opt/node" });
    expect(r).toMatchObject({
      state: "ready",
      version: "0.2.2-rc.1",
      versionMessage: null,
      models: ["DeepSeek-V4-Flash", "DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro"],
      efforts: ["off", "low", "high", "max"],
      supportedLevels: ["read_only", "workspace_write", "full_access"],
      message: null,
    });
    expect(r.capabilities).toMatchObject({ turns: { steering: "none" }, sessions: { resumable: true }, reports: { supportsMcp: true }, usage: { reportsContextUsage: "estimated" } });
    const [ver, run] = spawn.calls;
    expect(ver).toMatchObject({ command: "/opt/node", args: ["/data/acp/dsh/0.2.2-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js", "--version"] });
    expect(run!.args.slice(1, 4)).toEqual(["--profile", "acp", "--patch"]);
    expect(relative(dir, run!.args[4]!).split(sep)).toEqual([expect.stringMatching(/^acp-probe-[^/\\]+$/), "home", "opendots-patch.yml"]);
    expect(run!.env).toMatchObject({
      DSH_PERMISSION_MODE: "read-only",
      DSH_TELEMETRY_DISABLED: "1",
      DEEPSEEK_API_KEY: "opendots-probe-no-key",
      DEEPSEEK_BASE_URL: "http://127.0.0.1:9",
    });
    expect(run!.env.DSH_HOME!.startsWith(dir)).toBe(true);
    expect(run!.env.TMPDIR).toBeUndefined();
    const agent = spawn.agents[0]!;
    expect(agent.newSessions).toEqual([expect.objectContaining({ mcpServers: [] })]);
    expect(agent.newSessions[0]!.cwd.startsWith(dir)).toBe(true);
    expect(agent.prompts).toEqual([]);
    expect(agent.closes).toHaveLength(1);
    expect(spawn.children[0]!.isExited).toBe(true);
    expect(await readdir(dir)).toEqual([]);
  });

  it("版本低于、高于测试过的", async () => {
    const low = await probeAcpRuntime({ runtime: dshRuntime(), tmpRoot: dir, probeSpawn: fakeProbeSpawn({ version: "0.2.1" }), probeEnv });
    expect(low.versionMessage).toContain("建议升级");
    expect(low.message).toContain("建议升级");
    const high = await probeAcpRuntime({ runtime: dshRuntime(), tmpRoot: dir, probeSpawn: fakeProbeSpawn({ version: "dsh 0.2.2" }), probeEnv });
    expect(high.version).toBe("0.2.2");
    expect(high.versionMessage).toContain("回放测试");
    expect(dshVersionMessage("0.2.2-rc.1")).toBeNull();
    expect(compareVersions("0.2.2-rc.2", "0.2.2-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("0.2.2-rc.1", "0.2.2-beta.9")).toBeGreaterThan(0);
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
  });

  it("找不到程序：not_installed", async () => {
    const r = await probeAcpRuntime({ runtime: dshRuntime(), tmpRoot: dir, probeSpawn: fakeProbeSpawn({ notFound: true }), probeEnv });
    expect(r.state).toBe("not_installed");
    expect(r.message).toContain("安装");
    expect(await readdir(dir)).toEqual([]);
  });

  it("协议版本不是 1：条目不可用", async () => {
    const r = await probeAcpRuntime({ runtime: dshRuntime(), tmpRoot: dir, probeSpawn: fakeProbeSpawn({ makeAgent: () => new FakeAcpAgent({ protocolVersion: 2 }) }), probeEnv });
    expect(r.state).toBe("error");
    expect(r.message).toContain("协议版本是 2");
    expect(r.models).toEqual([]);
  });
});

describe("其他 ACP 条目的检测（m4-spec 7.2）", () => {
  it("只 initialize：版本取 agentInfo，提示没测试过；能力按 initialize；档位按条目配置", async () => {
    const spawn = fakeProbeSpawn({
      makeAgent: () =>
        new FakeAcpAgent({
          agentInfo: { name: "goose", version: "1.59.2" },
          capabilities: { loadSession: true, mcpCapabilities: { http: false } },
          authMethods: [{ id: "oauth", name: "浏览器登录" }],
        }),
    });
    const rt = genericRuntime({ levels: { workspace_write: { modeId: "auto", env: {}, args: [] } } });
    const r = await probeAcpRuntime({ runtime: rt, tmpRoot: dir, probeSpawn: spawn, probeEnv });
    expect(r).toMatchObject({ state: "ready", version: "1.59.2", versionMessage: UNTESTED_AGENT_MESSAGE, models: [], supportedLevels: ["workspace_write", "full_access"] });
    expect(r.capabilities).toMatchObject({ sessions: { resumable: true, resumeKeepsConfig: false }, reports: { supportsMcp: false } });
    expect(r.message).toContain("浏览器登录");
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.agents[0]!.newSessions).toEqual([]);
  });

  it("没填命令：not_installed，不起进程", async () => {
    const spawn = fakeProbeSpawn();
    const r = await probeAcpRuntime({ runtime: genericRuntime({ command: " " }), tmpRoot: dir, probeSpawn: spawn });
    expect(r.state).toBe("not_installed");
    expect(spawn.calls).toEqual([]);
  });

  it("驱动的 probe() 给出条目检测的几项，并更新驱动的能力", async () => {
    const d = createAcpDriver({
      processes: new FakeAcpProcesses(() => new FakeAcpAgent()),
      runtime: genericRuntime(),
      tmpRoot: dir,
      probeEnv,
      probeSpawn: fakeProbeSpawn({ makeAgent: () => new FakeAcpAgent({ capabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } }) }),
    });
    expect(d.capabilities.reports.supportsMcp).toBe(false);
    const p = await d.probe();
    expect(p).toMatchObject({ version: "0.0.1", loggedIn: null, state: "ready", supportedLevels: ["full_access"], windowsSandbox: null });
    expect(p.capabilities?.reports.supportsMcp).toBe(true);
    expect(d.capabilities.reports.supportsMcp).toBe(true);
    expect(d.kind).toBe("acp");
  });
});
