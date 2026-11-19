// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 当 Dot 大脑在 server 这边的启动参数（m5-spec 4.11）：条目、认证、按 owner 的代理令牌、环境变量白名单、设置。
// 驱动本身（runner 协议、核对、事件）在 adapter-claude 的 dot.test.ts 和 testkit 的 fake-claude-runner.test.ts 测。
import path from "node:path";
import { ClaudeDotOpenError, dotRunnerEnv } from "@opendots/adapter-claude";
import { AgentRuntime, Settings, type DotBrainOpenInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import type { ProxyOwner, ProxyOwnerBinding } from "../proxy/tokens.ts";
import { createClaudeDotLauncher, defaultDotProxyAccess, type ClaudeDotLauncherDeps, type DotProxyAccess, type DotProxyBinding } from "./claude-dot.ts";

const BASE = "/data/dots/dot_1/claude";

function runtime(over: Record<string, unknown> = {}): AgentRuntime {
  return AgentRuntime.parse({
    id: "rt:claude",
    kind: "claude",
    name: "claude",
    source: "builtin",
    enabled: true,
    accountId: "acc:claude",
    claude: { auth: "api_key", configDir: null, executable: null },
    modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "anthropic", useProxy: true },
    defaultModel: "claude-sonnet-5-5",
    status: { state: "ready" },
    createdAt: "2026-11-19T00:00:00.000Z",
    updatedAt: "2026-11-19T00:00:00.000Z",
    ...over,
  });
}

interface World {
  runtimes: Record<string, AgentRuntime>;
  dot: { brain: Record<string, unknown> } | null;
  session: { brain: Record<string, unknown>; brainGeneration: number; nativeThreadPending: boolean } | null;
  secrets: Record<string, string>;
  warns: string[];
}

function world(over: Partial<World> = {}): World {
  return {
    runtimes: { "rt:claude": runtime() },
    dot: { brain: { kind: "claude", runtimeId: "rt:claude", model: null, effort: null, contextWindow: null } },
    session: { brain: { kind: "claude", runtimeId: "rt:claude", model: null, effort: null, contextWindow: null }, brainGeneration: 3, nativeThreadPending: false },
    secrets: { anthropic: "sk-ant-api03-real-key" },
    warns: [],
    ...over,
  };
}

function deps(w: World): ClaudeDotLauncherDeps {
  const tables: Record<string, (id: string) => unknown> = {
    agentRuntimes: (id) => w.runtimes[id] ?? null,
    dots: () => w.dot,
    dotSessions: () => w.session,
  };
  return {
    store: { get: (table: string, id: string) => tables[table]!(id) } as unknown as ClaudeDotLauncherDeps["store"],
    vault: {
      reveal: (name: string) => {
        if (name === "broken") throw new Error("密钥库锁着");
        return w.secrets[name] ?? null;
      },
    } as unknown as ClaudeDotLauncherDeps["vault"],
    settings: () => Settings.parse({ dotBrain: { claudeCacheTtl: "5m", reseedMaxChars: 8000, toolTimeoutSec: 90 } }),
    hostEnv: {
      PATH: "/usr/bin:/bin",
      HOME: "/home/u",
      LANG: "C.UTF-8",
      HTTPS_PROXY: "http://proxy.example:3128",
      ANTHROPIC_API_KEY: "sk-host-must-not-leak",
      ANTHROPIC_BASE_URL: "https://host.example",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
    },
    platform: "linux",
    logger: { info: () => {}, debug: () => {}, warn: (m: string) => w.warns.push(m), error: (m: string) => w.warns.push(m) } as unknown as ClaudeDotLauncherDeps["logger"],
  };
}

/** 记下发、作废的假代理。 */
function proxy(): DotProxyAccess & { issued: DotProxyBinding[]; revoked: DotProxyBinding[]; fail: boolean } {
  const p = {
    issued: [] as DotProxyBinding[],
    revoked: [] as DotProxyBinding[],
    fail: false,
    baseUrl: (rt: string) => `http://127.0.0.1:7000/p/${rt}`,
    issue: (b: DotProxyBinding) => {
      if (p.fail) throw new Error("代理还没起来");
      p.issued.push(b);
      return `tok-dot-g${b.generation}`;
    },
    revoke: (b: DotProxyBinding) => {
      p.revoked.push(b);
    },
  };
  return p;
}

function input(over: Partial<DotBrainOpenInput> = {}): DotBrainOpenInput {
  return {
    dotId: "dot_1",
    sessionId: "ds_1",
    nativeThreadId: null,
    systemPrompt: "你是 Dot。",
    tools: [],
    mcp: { url: "http://127.0.0.1:7000/dot-mcp", token: "tok-mcp" },
    model: null,
    effort: null,
    contextWindow: null,
    dirs: { cwd: path.join(BASE, "work"), stateDir: BASE, tmpDir: path.join(BASE, "tmp") },
    auth: {},
    denyRead: [],
    ...over,
  };
}

async function rejectedWith(p: Promise<unknown>): Promise<ClaudeDotOpenError> {
  const e = await p.catch((x: unknown) => x);
  expect(e).toBeInstanceOf(ClaudeDotOpenError);
  expect((e as ClaudeDotOpenError).brainError).toBe("config_rejected");
  return e as ClaudeDotOpenError;
}

describe("Claude Dot 的启动参数", () => {
  it("API 密钥经代理（默认）：按 owner 发令牌、花费 proxy_estimate、每个 Dot 一个配置目录；环境里没有主机的密钥和代理变量", async () => {
    const w = world();
    const px = proxy();
    const l = await createClaudeDotLauncher(deps(w), px)(input());
    expect(px.issued).toEqual([{ owner: "dot", dotId: "dot_1", dotSessionId: "ds_1", generation: 3, runtimeId: "rt:claude" }]);
    expect(l).toMatchObject({
      runtimeId: "rt:claude",
      generation: 3,
      auth: "api_key",
      configDir: path.join(BASE, "config"),
      executable: null,
      modelApi: { baseUrl: "http://127.0.0.1:7000/p/rt:claude", token: "tok-dot-g3" },
      costSource: "proxy_estimate",
      nativeThreadPending: false,
      defaultModel: "claude-sonnet-5-5",
      cacheTtl: "5m",
      reseedMaxChars: 8000,
      mcpTimeoutMs: 90_000,
    });
    expect(l.env).toMatchObject({ PATH: "/usr/bin:/bin", HOME: "/home/u", TMPDIR: path.join(BASE, "tmp") });
    for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "HTTPS_PROXY"]) expect(l.env[k]).toBeUndefined();
    expect(JSON.stringify(l)).not.toContain("sk-ant-api03-real-key");
    l.release();
    expect(px.revoked).toEqual(px.issued);
  });

  it("同一个会话开了新的一代：旧一代结束时不作废新一代的令牌", async () => {
    const w = world();
    const px = proxy();
    const launch = createClaudeDotLauncher(deps(w), px);
    const old = await launch(input());
    w.session!.brainGeneration = 4;
    const cur = await launch(input());
    old.release();
    expect(px.revoked).toEqual([]);
    cur.release();
    expect(px.revoked.map((b) => b.generation)).toEqual([4]);
    cur.release();
    expect(px.revoked).toHaveLength(1);
  });

  it("关了代理：真密钥和上游地址只进 Claude 进程的环境（session.open 的 env），花费 agent_reported；主机的代理变量照传", async () => {
    const w = world({ runtimes: { "rt:claude": runtime({ modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "anthropic", useProxy: false } }) } });
    const px = proxy();
    const l = await createClaudeDotLauncher(deps(w), px)(input());
    expect(px.issued).toEqual([]);
    expect(l).toMatchObject({ modelApi: null, costSource: "agent_reported" });
    expect(l.env).toMatchObject({ ANTHROPIC_API_KEY: "sk-ant-api03-real-key", ANTHROPIC_BASE_URL: "https://api.anthropic.com", HTTPS_PROXY: "http://proxy.example:3128" });
    l.release();
    expect(px.revoked).toEqual([]);
  });

  it("复审 B-SEC-1：关了代理时条目 secretEnv 的变量进 Claude 进程的环境，并列进 secretEnvNames，驱动在 runner 进程的环境里去掉", async () => {
    const w = world({
      runtimes: {
        "rt:claude": runtime({
          modelApi: null,
          launch: { command: "/usr/bin/claude", secretEnv: { CLAUDE_CODE_OAUTH_TOKEN: "oauth", AWS_SECRET_ACCESS_KEY: "aws" } },
        }),
      },
      secrets: { oauth: "sk-ant-oat01-SECRET", aws: "AWS-SECRET-VALUE" },
    });
    const l = await createClaudeDotLauncher(deps(w), proxy())(input());
    expect(l).toMatchObject({ modelApi: null, costSource: "agent_reported" });
    expect(l.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SECRET", AWS_SECRET_ACCESS_KEY: "AWS-SECRET-VALUE" });
    expect([...(l.secretEnvNames ?? [])].sort()).toEqual(["AWS_SECRET_ACCESS_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
    const runnerEnv = dotRunnerEnv(l);
    expect(JSON.stringify(runnerEnv)).not.toContain("SECRET");
    expect(runnerEnv).toMatchObject({ PATH: "/usr/bin:/bin", HOME: "/home/u" });
    // 带模型接口的直接连法：ANTHROPIC_API_KEY 也列上（runnerProcessEnv 本来就去掉）
    const both = world({
      runtimes: {
        "rt:claude": runtime({
          modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "anthropic", useProxy: false },
          launch: { command: "/usr/bin/claude", secretEnv: { AWS_SECRET_ACCESS_KEY: "aws" } },
        }),
      },
      secrets: { anthropic: "sk-ant-api03-real-key", aws: "AWS-SECRET-VALUE" },
    });
    const l2 = await createClaudeDotLauncher(deps(both), proxy())(input());
    expect(l2.secretEnvNames).toEqual(["AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY"]);
    expect(JSON.stringify(dotRunnerEnv(l2))).not.toMatch(/SECRET|sk-ant/);
    // 走代理时没有要去掉的
    expect((await createClaudeDotLauncher(deps(world()), proxy())(input())).secretEnvNames).toEqual([]);
  });

  it("订阅登录：用条目的配置目录、不走代理、花费 unmetered；会话编号还没落库（nativeThreadPending）照传", async () => {
    const w = world({
      runtimes: { "rt:claude": runtime({ claude: { auth: "subscription", configDir: "/home/u/.config/opendots-claude", executable: "/opt/claude" }, modelApi: null }) },
    });
    w.session!.nativeThreadPending = true;
    const px = proxy();
    const l = await createClaudeDotLauncher(deps(w), px)(input());
    expect(l).toMatchObject({ auth: "subscription", configDir: "/home/u/.config/opendots-claude", executable: "/opt/claude", modelApi: null, costSource: "unmetered", nativeThreadPending: true });
    expect(px.issued).toEqual([]);
  });

  it("会话还没落库时用 Dot 现在的大脑；会话的大脑快照优先", async () => {
    const w = world({ session: null, runtimes: { "rt:claude": runtime(), "rt:claude2": runtime({ id: "rt:claude2", name: "claude2" }) } });
    const px = proxy();
    expect((await createClaudeDotLauncher(deps(w), px)(input())).generation).toBe(0);
    w.session = { brain: { kind: "claude", runtimeId: "rt:claude2", model: null, effort: null, contextWindow: null }, brainGeneration: 1, nativeThreadPending: false };
    expect((await createClaudeDotLauncher(deps(w), px)(input())).runtimeId).toBe("rt:claude2");
  });

  it("配置不对 → config_rejected，说清楚哪里不对", async () => {
    const px = proxy();
    const run = (w: World) => createClaudeDotLauncher(deps(w), px)(input());
    expect((await rejectedWith(run(world({ runtimes: {} })))).message).toContain("不存在");
    expect((await rejectedWith(run(world({ runtimes: { "rt:claude": runtime({ kind: "acp", name: "dsh" }) } })))).message).toContain("不是 Claude");
    const api = { brain: { kind: "api", modelProfileId: "mp_1" } };
    expect((await rejectedWith(run(world({ dot: api, session: null })))).message).toContain("不是外部大脑");
    const codex = { brain: { kind: "codex", runtimeId: "rt:codex", model: null, effort: null, contextWindow: null }, brainGeneration: 1, nativeThreadPending: false };
    expect((await rejectedWith(run(world({ session: codex })))).message).toContain("不是 Claude");
    const sub = runtime({ claude: { auth: "subscription", configDir: null, executable: null }, modelApi: null });
    expect((await rejectedWith(run(world({ runtimes: { "rt:claude": sub } })))).message).toContain("没有配置目录");
    expect((await rejectedWith(run(world({ secrets: {} })))).message).toContain("密钥");
    const noKey = runtime({ modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: null, useProxy: true } });
    expect((await rejectedWith(run(world({ runtimes: { "rt:claude": noKey } })))).message).toContain("密钥");
    const broken = runtime({ modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "broken", useProxy: false } });
    const w = world({ runtimes: { "rt:claude": broken } });
    expect((await rejectedWith(run(w))).message).toContain("密钥");
    expect(w.warns.join("\n")).toContain("读密钥失败");
    expect((await rejectedWith(run(world({ runtimes: { "rt:claude": runtime({ modelApi: null }) } })))).message).toContain("没有配置模型接口");
    px.fail = true;
    expect((await rejectedWith(run(world()))).message).toContain("代理还没起来");
    expect(px.issued).toEqual([]);
  });

  it("默认的代理接法：issue → ProxyTokens.issueFor、revoke → revokeOwner；没有 issueFor 时失败即关闭", () => {
    const calls: unknown[] = [];
    const tokens = {
      issueFor: (b: ProxyOwnerBinding) => {
        calls.push(["issueFor", b]);
        return "tok";
      },
      revokeOwner: (o: ProxyOwner) => calls.push(["revokeOwner", o]),
    };
    const modelProxy = { baseUrl: (rt: string) => `http://127.0.0.1:1/p/${rt}` };
    const a = defaultDotProxyAccess({ proxyTokens: tokens, modelProxy } as unknown as Parameters<typeof defaultDotProxyAccess>[0]);
    const b: DotProxyBinding = { owner: "dot", dotId: "dot_1", dotSessionId: "ds_1", generation: 2, runtimeId: "rt:claude" };
    expect(a.issue(b)).toBe("tok");
    a.revoke(b);
    expect(a.baseUrl("rt:claude")).toBe("http://127.0.0.1:1/p/rt:claude");
    expect(calls).toEqual([
      ["issueFor", b],
      ["revokeOwner", { owner: "dot", dotId: "dot_1", dotSessionId: "ds_1" }],
    ]);
    const old = defaultDotProxyAccess({ proxyTokens: { issue: () => "agent-token" }, modelProxy } as unknown as Parameters<typeof defaultDotProxyAccess>[0]);
    expect(() => old.issue(b)).toThrow("issueFor");
    expect(() => old.revoke(b)).not.toThrow();
  });
});
