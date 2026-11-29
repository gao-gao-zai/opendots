// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的 Claude（m7-spec 8.2，A2）：驱动按 remote() 现算 node、runner、SDK、claude、配置目录，经进程管理器在服务器上起；
// runner 从自己的环境（助手从登录环境填的）挑要继承的变量；session.updated 里的账号信息换成花费来源；检测按账号信息判断登录。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, AgentRuntime, OpenSessionInput } from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeOpenError, createClaudeDriver } from "../src/driver.ts";
import type { ClaudeDriverDeps, ClaudeRemoteLaunch } from "../src/launch.ts";
import { probeClaudeRuntime } from "../src/probe.ts";
import { remoteClaudeCostSource, type ClaudeSession } from "../src/session.ts";
import { FakeProcesses, InProcessRunner, runtime, sdkLayout } from "./harness.ts";

let dir: string;
let sdkEntry: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-adapter-claude-remote-"));
  sdkEntry = sdkLayout(path.join(dir, "sdk"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const SERVER_ENV = { PATH: "/nonexistent-bin", ANTHROPIC_API_KEY: "sk-server", HTTPS_PROXY: "http://p:1", OTHER: "o" };

function remoteRuntime(over: Partial<AgentRuntime> = {}): AgentRuntime {
  return runtime({
    id: "rt:claude@mch_1",
    name: "Claude@gpu1",
    source: "machine",
    machineId: "mch_1",
    accountId: "acc:claude@mch_1",
    claude: null,
    modelApi: null,
    remote: { executable: null, configDir: null, readUserSettings: true },
    ...over,
  } as Partial<AgentRuntime>);
}

function launch(over: Partial<ClaudeRemoteLaunch> = {}): ClaudeRemoteLaunch {
  return {
    machine: { kind: "remote", machineId: "mch_1", inheritEnv: { names: ["HTTPS_PROXY"], prefixes: ["ANTHROPIC_", "CLAUDE_CODE_"] }, claudeRunner: true },
    nodePath: "/home/u/.opendots-remote/clients/inst/node",
    runnerEntry: "/home/u/.opendots-remote/bin/hv/claude-runner.mjs",
    sdkEntry,
    executable: "/home/u/.local/bin/claude",
    configDir: null,
    readUserSettings: true,
    inheritEnv: { names: ["HTTPS_PROXY"], prefixes: ["ANTHROPIC_", "CLAUDE_CODE_"] },
    machineName: "gpu1",
    ...over,
  };
}

function input(over: Partial<OpenSessionInput> = {}): OpenSessionInput {
  return {
    agentId: "agt_1",
    generation: 1,
    cwd: "/home/u/proj",
    model: "sonnet",
    reasoningEffort: null,
    preset: "ask",
    network: false,
    env: { PATH: "/usr/bin", HOME: "/home/u", LANG: "C.UTF-8" },
    denyRead: ["/home/u/.ssh"],
    tmpDir: "/home/u/.opendots-remote/clients/inst/tmp/agents/x",
    developerInstructions: "DEV",
    mcpServers: [{ name: "opendots_agent", url: "http://127.0.0.1:40000/mcp", bearerToken: "tok" }],
    resume: null,
    sessionId: "aaaaaaaa-1111-4111-8111-000000000001",
    runtimeId: "rt:claude@mch_1",
    stateDir: null,
    modelApi: null,
    ...over,
  };
}

function driver(p: FakeProcesses, l: () => ClaudeRemoteLaunch = () => launch(), rt = remoteRuntime()) {
  return createClaudeDriver({ processes: p, runtime: rt, nodePath: "", runnerEntry: "", sdkEntry: null, remote: l });
}

describe("服务器上的 Claude 驱动", () => {
  it("按 remote() 起：机器带继承的变量和 claudeRunner，命令是服务器上的 node 和 runner；不在本机建配置目录", async () => {
    const p = new FakeProcesses(() => new InProcessRunner({ env: SERVER_ENV }));
    const s = (await driver(p).openSession(input())) as ClaudeSession;
    expect(p.specs[0]).toMatchObject({
      machine: launch().machine,
      command: "/home/u/.opendots-remote/clients/inst/node",
      args: ["/home/u/.opendots-remote/bin/hv/claude-runner.mjs", "--sdk", sdkEntry],
      cwd: "/home/u/proj",
      env: { PATH: "/usr/bin", HOME: "/home/u", LANG: "C.UTF-8" },
    });
    expect(p.last.requests("initialize")[0]?.params).toMatchObject({ executable: "/home/u/.local/bin/claude" });
    expect(p.last.requests("session.open")[0]?.params).toMatchObject({
      configDir: null,
      modelApi: null,
      remote: { inheritEnv: { names: ["HTTPS_PROXY"], prefixes: ["ANTHROPIC_", "CLAUDE_CODE_"] }, readUserSettings: true },
    });
    const env = p.last.sdk.last.options.env;
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: "sk-server", HTTPS_PROXY: "http://p:1" });
    expect(env.OTHER).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(p.last.sdk.last.options.settingSources).toEqual(["user"]);
    // 默认的假 SDK 账号是 ANTHROPIC_API_KEY：按 SDK 报的美元记；账号信息本身不往外传
    const events: AgentEvent[] = [];
    s.onEvent((e) => events.push(e));
    expect(events[0]).toMatchObject({ type: "session.updated", status: "ready", costSource: "agent_reported" });
    expect("account" in (events[0] as object)).toBe(false);
  });

  it("订阅登录记 unmetered，读不出记 unknown_auth；本机的会话不带 costSource", async () => {
    for (const [account, source] of [
      [{ tokenSource: "claude.ai", subscriptionType: "max" }, "unmetered"],
      [{ tokenSource: "none", apiKeySource: "none" }, "unknown_auth"],
    ] as const) {
      const p = new FakeProcesses(() => {
        const r = new InProcessRunner({ env: SERVER_ENV });
        r.sdk.onQuery = (q) => {
          q.account = { ...account };
        };
        return r;
      });
      const s = (await driver(p).openSession(input())) as ClaudeSession;
      const events: AgentEvent[] = [];
      s.onEvent((e) => events.push(e));
      expect(events[0]).toMatchObject({ type: "session.updated", costSource: source });
    }
    expect(remoteClaudeCostSource(null)).toBe("unknown_auth");
    const local = new FakeProcesses();
    const s = (await createClaudeDriver({ processes: local, runtime: runtime(), nodePath: "/usr/bin/node", runnerEntry: "/r.ts", sdkEntry }).openSession(
      input({ stateDir: path.join(dir, "st"), runtimeId: "rt:claude" }),
    )) as ClaudeSession;
    const ev: AgentEvent[] = [];
    s.onEvent((e) => ev.push(e));
    expect(ev[0]).not.toHaveProperty("costSource");
  });

  it("服务器上没装 SDK：提示在机器页让服务器装；remote() 抛的错原样往外抛；runner 太旧（不支持 remote）打不开", async () => {
    await expect(driver(new FakeProcesses(), () => launch({ sdkEntry: null })).openSession(input())).rejects.toThrow("让服务器装 SDK");
    const unavailable = new Error("连不上");
    await expect(
      driver(new FakeProcesses(), () => {
        throw unavailable;
      }).openSession(input()),
    ).rejects.toBe(unavailable);
    const old = new FakeProcesses(
      () =>
        new InProcessRunner({
          rewrite: (f) => (f.result && typeof f.result === "object" && "features" in (f.result as object) ? { ...f, result: { ...(f.result as object), features: ["dot"] } } : f),
        }),
    );
    await expect(driver(old).openSession(input())).rejects.toBeInstanceOf(ClaudeOpenError);
    await expect(driver(old).openSession(input())).rejects.toThrow("太旧");
  });

  it("服务器上找不到 claude：not_installed，提示在服务器上装 claude", async () => {
    const r = new InProcessRunner({ cliVersion: null });
    const d: ClaudeDriverDeps = {
      processes: new FakeProcesses(),
      runtime: remoteRuntime(),
      nodePath: "",
      runnerEntry: "",
      sdkEntry: null,
      remote: () => launch({ executable: null }),
      probeEnv: { PATH: "/usr/bin" },
      probeSpawn: () => r.probeChild(),
    };
    const o = await probeClaudeRuntime(d);
    expect(o.state).toBe("not_installed");
    expect(o.message).toContain("服务器 gpu1 上找不到 claude");
  });
});

describe("服务器上的 Claude 检测", () => {
  function probeDeps(r: InProcessRunner, over: Partial<ClaudeRemoteLaunch> = {}) {
    const spawned: { command: string; args: string[]; env: Record<string, string> }[] = [];
    const d: ClaudeDriverDeps = {
      processes: new FakeProcesses(),
      runtime: remoteRuntime(),
      nodePath: "",
      runnerEntry: "",
      sdkEntry: null,
      remote: () => launch(over),
      probeEnv: { PATH: "/usr/bin", HOME: "/home/u" },
      probeSpawn: (command, args, opts) => {
        spawned.push({ command, args, env: opts.env });
        return r.probeChild();
      },
    };
    return { d, spawned };
  }

  it("起服务器上的 runner，probe 带 remote；已登录按账号信息判断", async () => {
    const r = new InProcessRunner({ env: SERVER_ENV });
    r.sdk.onQuery = (q) => {
      q.account = { tokenSource: "claude.ai", subscriptionType: "pro" };
    };
    const { d, spawned } = probeDeps(r, { configDir: "/home/u/.claude-work" });
    const o = await probeClaudeRuntime(d);
    expect(o.state).toBe("ready");
    expect(spawned[0]).toMatchObject({ command: launch().nodePath, args: [launch().runnerEntry, "--sdk", sdkEntry] });
    expect(r.received.find((f) => f.method === "probe")?.params).toMatchObject({ configDir: "/home/u/.claude-work", remote: { readUserSettings: true } });
    expect(r.sdk.last.options.env.CLAUDE_CONFIG_DIR).toBe("/home/u/.claude-work");
    expect(r.sdk.last.options.env.ANTHROPIC_API_KEY).toBe("sk-server");
  });

  it("没登录：needs_auth，提示在服务器上 /login；没装 SDK：not_installed，不起进程", async () => {
    const r = new InProcessRunner({ env: SERVER_ENV });
    r.sdk.onQuery = (q) => {
      q.account = { tokenSource: "none", apiKeySource: "none" };
    };
    const o = await probeClaudeRuntime(probeDeps(r).d);
    expect(o.state).toBe("needs_auth");
    expect(o.message).toContain("/login");
    const none = probeDeps(new InProcessRunner(), { sdkEntry: null });
    const o2 = await probeClaudeRuntime(none.d);
    expect(o2).toMatchObject({ state: "not_installed" });
    expect(o2.message).toContain("让服务器装 SDK");
    expect(none.spawned).toEqual([]);
  });
});

describe("服务器上的 Claude：本机密钥绊线（A2 复核第 2 条）", () => {
  it("开会话：session.open 的原始 env 先交给 checkRemoteEnv（含 runnerProcessEnv 会去掉的 ANTHROPIC_*），它抛就不起进程", async () => {
    const checked: { env: Record<string, string>; what: string }[] = [];
    const p = new FakeProcesses(() => new InProcessRunner({ env: SERVER_ENV }));
    const env = { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-local-leak", X_API_KEY: "k" };
    const mk = (check: ClaudeDriverDeps["checkRemoteEnv"]) =>
      createClaudeDriver({
        processes: p,
        runtime: remoteRuntime(),
        nodePath: "",
        runnerEntry: "",
        sdkEntry: null,
        remote: () => launch(),
        ...(check ? { checkRemoteEnv: check } : {}),
      });
    await mk((e, what) => void checked.push({ env: { ...e }, what })).openSession(input({ network: true, env }));
    expect(checked).toEqual([{ env, what: "session.open" }]);
    // 进程的环境照旧过滤（runnerProcessEnv），session.open 的 env 是原始的
    expect(p.specs[0]!.env).toEqual({ PATH: "/usr/bin" });
    const n = p.specs.length;
    await expect(
      mk(() => {
        throw new Error("混进了本机密钥");
      }).openSession(input({ env })),
    ).rejects.toThrow("混进了本机密钥");
    expect(p.specs).toHaveLength(n);
  });

  it("检测：probe 的 env 交给 checkRemoteEnv，它抛就报错、不起 runner", async () => {
    const checked: string[] = [];
    const spawned: string[] = [];
    const r = new InProcessRunner({ env: SERVER_ENV });
    const base: ClaudeDriverDeps = {
      processes: new FakeProcesses(),
      runtime: remoteRuntime(),
      nodePath: "",
      runnerEntry: "",
      sdkEntry: null,
      remote: () => launch(),
      probeEnv: { PATH: "/usr/bin", ANTHROPIC_AUTH_TOKEN: "local-token-xyz" },
      probeSpawn: (command) => {
        spawned.push(command);
        return r.probeChild();
      },
    };
    await probeClaudeRuntime({ ...base, checkRemoteEnv: (e, what) => void checked.push(`${what}:${Object.keys(e).sort().join(",")}`) });
    expect(checked).toEqual(["probe:ANTHROPIC_AUTH_TOKEN,PATH"]);
    expect(spawned).toHaveLength(1);
    const o = await probeClaudeRuntime({
      ...base,
      checkRemoteEnv: () => {
        throw new Error("混进了本机密钥（anthropic）");
      },
    });
    expect(o.state).toBe("error");
    expect(o.message).toContain("混进了本机密钥");
    expect(spawned).toHaveLength(1);
  });
});

describe("服务器上的 Claude：stderr 回本机之前打码（A2 复核第 3 条）", () => {
  const userinfo = (t: string) => t.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s@]+@/g, "$1***@");

  it("开会话失败：ClaudeOpenError 的 stderr、原因里地址的 user:pass@ 去掉；本机的条目不过这一道", async () => {
    const mk = (remote: boolean) => {
      const p = new FakeProcesses(() => {
        const r = new InProcessRunner({ env: SERVER_ENV });
        r.sdk.onQuery = (q) => {
          q.initError = new Error("连不上 http://bob:hunter2pw@proxy.corp:3128");
          r.writeStderr("claude: ECONNREFUSED via https://bob:hunter2pw@proxy.corp:3128/\n");
        };
        return r;
      });
      return remote
        ? createClaudeDriver({ processes: p, runtime: remoteRuntime(), nodePath: "", runnerEntry: "", sdkEntry: null, remote: () => launch(), redactRemoteOutput: userinfo })
        : createClaudeDriver({ processes: p, runtime: runtime(), nodePath: "/usr/bin/node", runnerEntry: "/r.ts", sdkEntry, redactRemoteOutput: userinfo });
    };
    const e = (await mk(true).openSession(input()).catch((x: unknown) => x)) as ClaudeOpenError;
    expect(e).toBeInstanceOf(ClaudeOpenError);
    expect(e.message).not.toContain("hunter2pw");
    expect(e.stderr).toContain("https://***@proxy.corp:3128/");
    expect(e.message).toContain("http://***@proxy.corp:3128");
    const local = (await mk(false)
      .openSession(input({ stateDir: path.join(dir, "st"), runtimeId: "rt:claude" }))
      .catch((x: unknown) => x)) as ClaudeOpenError;
    expect(local.stderr).toContain("bob:hunter2pw@");
  });

  it("检测失败：结果里的 stderr 和原因去掉 user:pass@；截断过的开头半行不要", async () => {
    const dead = new InProcessRunner({ inbound: () => null });
    const d: ClaudeDriverDeps = {
      processes: new FakeProcesses(),
      runtime: remoteRuntime(),
      nodePath: "",
      runnerEntry: "",
      sdkEntry: null,
      remote: () => launch(),
      probeEnv: { PATH: "/usr/bin" },
      redactRemoteOutput: userinfo,
      probeSpawn: () => {
        const c = dead.probeChild();
        setImmediate(() => {
          // 只留最后 4000 个字符：开头那个地址正好截成半个（`2pw@proxy…`，认不出是地址），后面再来一行完整的
          const tail = "fetch failed: https://bob:hunter2pw@proxy.corp:3128/v1\n";
          const kept = `2pw@proxy.corp:3128 ${"x".repeat(4000 - 20 - 1 - tail.length)}\n${tail}`;
          expect(kept).toHaveLength(4000);
          dead.writeStderr(`proxy http://bob:hunter${kept}`);
          dead.kill(9, null);
        });
        return c;
      },
    };
    const o = await probeClaudeRuntime(d);
    expect(o.state).toBe("error");
    expect(o.message).toContain("claude-runner 提前退出");
    expect(o.message).toContain("fetch failed: https://***@proxy.corp:3128/v1");
    expect(o.message).not.toContain("hunter2pw");
    expect(o.message).not.toContain("2pw@");
  });
});
