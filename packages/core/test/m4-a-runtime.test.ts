// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目的命令（m4-spec 第 2、7 节、13.1）：补齐内置条目、建、改、删、检测、安装、记结果，以及谁能发。
import { ANTIGRAVITY_RUNTIME_ID, BUILTIN_RUNTIME_ID, CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, type CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { addAcp, archiveAgent, caps, enableClaude, ensureBuiltin, probeResult, putSecret } from "./m4-a-helpers.ts";
import { boot, setup, spawn } from "./regress/helpers.ts";

const acpBody = (name: string, extra: Record<string, unknown> = {}) =>
  ({ type: "runtime.create", payload: { kind: "acp", source: "local", name, launch: { command: "/usr/bin/agent" }, ...extra } }) as CommandBodyInput;

describe("runtime.ensure_builtin（13.1）", () => {
  it("补齐五个内置条目", () => {
    const { s } = setup();
    expect(ensureBuiltin(s).result).toEqual({ created: [CODEX_RUNTIME_ID, CLAUDE_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, BUILTIN_RUNTIME_ID, ANTIGRAVITY_RUNTIME_ID] });
    expect(s.get("agentRuntimes", CODEX_RUNTIME_ID)).toMatchObject({ kind: "codex", name: "codex", source: "builtin", enabled: true, accountId: "acc:codex:default" });
    expect(s.get("agentRuntimes", CLAUDE_RUNTIME_ID)).toMatchObject({
      kind: "claude",
      name: "claude",
      enabled: false,
      accountId: "acc:claude",
      claude: { auth: "api_key", configDir: null, executable: null },
      modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: null, useProxy: true },
      status: { state: "unknown", supportedLevels: ["read_only", "ask", "workspace_write", "full_access"] },
    });
    expect(s.get("agentRuntimes", DEEPSEEK_HARNESS_RUNTIME_ID)).toMatchObject({
      kind: "acp",
      name: "deepseek-harness",
      enabled: false,
      launch: { command: "dsh", args: ["--profile", "acp"], env: {}, secretEnv: {} },
      modelApi: { upstreamUrl: "https://api.deepseek.com/anthropic", secretName: null, useProxy: true, extraPaths: ["/v1/files"] },
      status: { supportedLevels: ["read_only", "workspace_write", "full_access"] },
    });
  });

  it("已经有的不动：再补一次只记一条 timer.skipped", () => {
    const { s } = setup();
    ensureBuiltin(s);
    s.run("user", { type: "runtime.update", payload: { runtimeId: CODEX_RUNTIME_ID, name: "本机codex" } });
    const again = ensureBuiltin(s);
    expect(again.result).toEqual({ created: [] });
    expect(again.events.map((e) => e.type)).toEqual(["timer.skipped"]);
    expect(s.get("agentRuntimes", CODEX_RUNTIME_ID).name).toBe("本机codex");
  });
});

describe("谁能发（13.1）", () => {
  it("建、改、删、装只有你能发；检测平台也能发，Dot 不能", () => {
    const { s } = setup();
    ensureBuiltin(s);
    const bodies: CommandBodyInput[] = [
      acpBody("x"),
      { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: false } },
      { type: "runtime.delete", payload: { runtimeId: CLAUDE_RUNTIME_ID } },
      { type: "runtime.install", payload: { runtimeId: CLAUDE_RUNTIME_ID } },
    ];
    for (const b of bodies) {
      expect(s.try("runtime", b), b.type).toMatchObject({ ok: false, code: "forbidden" });
      expect(s.try("dot", b), b.type).toMatchObject({ ok: false, code: "forbidden" });
    }
    expect(s.try("dot", { type: "runtime.probe", payload: { runtimeId: CLAUDE_RUNTIME_ID } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("runtime", { type: "runtime.probe", payload: { runtimeId: CLAUDE_RUNTIME_ID } }).ok).toBe(true);
  });
});

describe("runtime.create（2.2、2.3）", () => {
  it("建本地命令的 ACP 条目：rt_ 编号、账号、默认停用、只支持完全访问", () => {
    const { s } = setup();
    const r = s.run("user", acpBody("我的-agent2"));
    const id = (r.result as { runtimeId: string }).runtimeId;
    expect(id).toMatch(/^rt_/);
    expect(s.get("agentRuntimes", id)).toMatchObject({
      kind: "acp",
      source: "local",
      name: "我的-agent2",
      enabled: false,
      accountId: `acc:${id}`,
      status: { state: "unknown", supportedLevels: ["full_access"] },
    });
    expect(s.pending("runtime.probe")).toHaveLength(0);
  });

  it("名字只能用字母、数字、-、中文，全局唯一（还没补齐的内置名字也占着）", () => {
    const { s } = setup();
    for (const bad of ["", "a b", "a_b", "x/y", "名字!"]) expect(s.try("user", acpBody(bad)), JSON.stringify(bad)).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", acpBody("claude"))).toMatchObject({ ok: false, code: "conflict" });
    s.run("user", acpBody("one"));
    expect(s.try("user", acpBody("one"))).toMatchObject({ ok: false, code: "conflict" });
  });

  it("按种类核对配置：ACP 要命令；Claude 默认 API 密钥并带上默认接口；订阅登录不带接口", () => {
    const { s } = setup();
    expect(s.try("user", { type: "runtime.create", payload: { kind: "acp", source: "local", name: "nolaunch" } })).toMatchObject({ ok: false, code: "bad_request" });
    const c1 = (s.run("user", { type: "runtime.create", payload: { kind: "claude", source: "local", name: "claude2" } }).result as { runtimeId: string }).runtimeId;
    expect(s.get("agentRuntimes", c1)).toMatchObject({ claude: { auth: "api_key" }, modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: null } });
    const c2 = (
      s.run("user", {
        type: "runtime.create",
        payload: { kind: "claude", source: "local", name: "claude3", claude: { auth: "subscription", configDir: "/home/u/.claude-b" } },
      }).result as { runtimeId: string }
    ).runtimeId;
    expect(s.get("agentRuntimes", c2)).toMatchObject({ claude: { auth: "subscription", configDir: "/home/u/.claude-b" }, modelApi: null });
    expect(
      s.try("user", {
        type: "runtime.create",
        payload: { kind: "claude", source: "local", name: "claude4", claude: { auth: "subscription" }, modelApi: { upstreamUrl: "https://x", secretName: null } },
      }),
    ).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("经代理的通用 ACP 要填令牌、地址放进哪个环境变量；用到的密钥要在密钥库里", () => {
    const { s } = setup();
    const api = { upstreamUrl: "https://api.example.com", secretName: null, useProxy: true };
    expect(s.try("user", acpBody("p1", { modelApi: api }))).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.run("user", acpBody("p2", { modelApi: { ...api, tokenEnv: "EX_KEY", baseUrlEnv: "EX_URL" } })).result).toMatchObject({});
    expect(s.try("user", acpBody("p3", { modelApi: { ...api, useProxy: false, secretName: "nope" } }))).toMatchObject({ ok: false, code: "not_found" });
    expect(s.try("user", acpBody("p4", { launch: { command: "x", secretEnv: { K: "nope" } } }))).toMatchObject({ ok: false, code: "not_found" });
    putSecret(s, "nope");
    expect(s.run("user", acpBody("p5", { launch: { command: "x", secretEnv: { K: "nope" } } })).ok).toBe(true);
  });
});

describe("runtime.update（13.1、5.3）", () => {
  it("启用前要选密钥；启用了附带检测；同一个条目排着的检测不重复排", () => {
    const { s } = setup();
    ensureBuiltin(s);
    expect(s.try("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true } })).toMatchObject({ ok: false, code: "invalid_state" });
    enableClaude(s);
    expect(s.get("agentRuntimes", CLAUDE_RUNTIME_ID)).toMatchObject({ enabled: true, status: { state: "ready" } });
    // enableClaude 里启用时排的检测还没跑：改模型接口不再排第二个。
    expect(s.pending("runtime.probe")).toHaveLength(1);
    const r = s.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, modelApi: { upstreamUrl: "https://gw.example.com", secretName: "anthropic" } } });
    expect(r.result).toEqual({ runtimeId: CLAUDE_RUNTIME_ID, probing: false });
    s.succeed(s.one("runtime.probe"));
    const r2 = s.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, claude: { auth: "api_key", configDir: null, executable: "/opt/claude" } } });
    expect(r2.result).toEqual({ runtimeId: CLAUDE_RUNTIME_ID, probing: true });
    // 只改名字、默认模型不检测。
    s.succeed(s.one("runtime.probe"));
    expect(s.run("user", { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, name: "克劳德" } }).result).toEqual({ runtimeId: CLAUDE_RUNTIME_ID, probing: false });
  });

  it("改 Claude 的认证方式：有没归档的 Agent 用它就拒绝；只剩已归档的可以改；换成订阅登录去掉模型接口", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    enableClaude(s);
    const a = (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "c", brief: "b", preset: "read_only", runtimeId: CLAUDE_RUNTIME_ID } }).result as { agentId: string })
      .agentId;
    const sub = { type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, claude: { auth: "subscription", configDir: null, executable: null } } } as CommandBodyInput;
    expect(s.try("user", sub)).toMatchObject({ ok: false, code: "invalid_state" });
    archiveAgent(s, a);
    expect(s.get("agents", a).status).toBe("archived");
    s.run("user", sub);
    expect(s.get("agentRuntimes", CLAUDE_RUNTIME_ID)).toMatchObject({ claude: { auth: "subscription" }, modelApi: null });
  });

  it("Codex 条目只能改名字和启用开关；ACP 不能去掉启动命令", () => {
    const { s } = setup();
    ensureBuiltin(s);
    expect(s.try("user", { type: "runtime.update", payload: { runtimeId: CODEX_RUNTIME_ID, defaultModel: "gpt-x" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", { type: "runtime.update", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, launch: null } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.run("user", { type: "runtime.update", payload: { runtimeId: CODEX_RUNTIME_ID, enabled: false } }).ok).toBe(true);
  });

  it("按档位填了设置，支持的档位跟着变（3.7）", () => {
    const { s } = setup();
    const id = addAcp(s, "agentx");
    expect(s.get("agentRuntimes", id).status.supportedLevels).toEqual(["full_access"]);
    s.run("user", { type: "runtime.update", payload: { runtimeId: id, launch: { command: "/usr/bin/agent", levels: { read_only: { modeId: "plan" } } } } } as CommandBodyInput);
    expect(s.get("agentRuntimes", id).status.supportedLevels).toEqual(["read_only", "full_access"]);
  });

  it("去掉还有没归档的 Agent 在用的档位：拒绝并写明几个；改这一档的内容可以；只剩已归档的可以去掉", () => {
    const { s, rootWs } = setup();
    const id = addAcp(s, "agentl", { levels: { read_only: { modeId: "plan" }, workspace_write: { modeId: "edit" } } });
    const create = () =>
      (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "l", brief: "b", preset: "read_only", runtimeId: id } } as CommandBodyInput).result as { agentId: string })
        .agentId;
    const a = create();
    const b = create();
    const levels = (l: Record<string, unknown>) => ({ type: "runtime.update", payload: { runtimeId: id, launch: { command: "/usr/bin/agent", levels: l } } }) as CommandBodyInput;
    const r = s.try("user", levels({ workspace_write: { modeId: "edit" } }));
    expect(r).toMatchObject({ ok: false, code: "invalid_state" });
    expect((r as { message: string }).message).toContain("还有 2 个没归档的 Agent");
    expect((r as { message: string }).message).toContain('"只读"');
    // 去掉没人用的那一档、改在用的那一档的内容：照常。
    expect(s.run("user", levels({ read_only: { modeId: "readonly" } })).ok).toBe(true);
    expect(s.get("agentRuntimes", id).status.supportedLevels).toEqual(["read_only", "full_access"]);
    archiveAgent(s, a);
    archiveAgent(s, b);
    expect(s.run("user", levels({})).ok).toBe(true);
    expect(s.get("agentRuntimes", id).status.supportedLevels).toEqual(["full_access"]);
  });
});

describe("runtime.delete（2.3）", () => {
  it("内置的不能删；有 Agent 用（已归档的也算）不能删；默认条目不能删；其余发 runtime.deleted", () => {
    const { s, rootWs } = setup();
    ensureBuiltin(s);
    expect(s.try("user", { type: "runtime.delete", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID } })).toMatchObject({ ok: false, code: "forbidden" });
    const used = addAcp(s, "used");
    const a = (s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "x", brief: "b", preset: "full_access", runtimeId: used } }).result as { agentId: string }).agentId;
    archiveAgent(s, a);
    expect(s.try("user", { type: "runtime.delete", payload: { runtimeId: used } })).toMatchObject({ ok: false, code: "invalid_state", message: expect.stringContaining("已归档的也算") });
    const dflt = addAcp(s, "dflt");
    s.run("user", { type: "settings.update", payload: { patch: { agents: { defaultRuntime: dflt } } } });
    expect(s.try("user", { type: "runtime.delete", payload: { runtimeId: dflt } })).toMatchObject({ ok: false, code: "invalid_state" });
    const free = addAcp(s, "free");
    const r = s.run("user", { type: "runtime.delete", payload: { runtimeId: free } });
    expect(r.events.map((e) => e.type)).toEqual(["runtime.deleted"]);
    expect(s.state.get("agentRuntimes", free)).toBeNull();
  });
});

describe("runtime.probe、runtime.install（7.1、4.7）", () => {
  it("检测发效果，同一个条目排着的不重复；动作本身失败的标为 error", () => {
    const { s } = setup();
    ensureBuiltin(s);
    expect(s.run("user", { type: "runtime.probe", payload: { runtimeId: CLAUDE_RUNTIME_ID } }).result).toEqual({ runtimeId: CLAUDE_RUNTIME_ID, queued: true });
    expect(s.run("runtime", { type: "runtime.probe", payload: { runtimeId: CLAUDE_RUNTIME_ID } }).result).toEqual({ runtimeId: CLAUDE_RUNTIME_ID, queued: false });
    const eff = s.one("runtime.probe");
    expect(eff.queueKey).toBe(`runtime:${CLAUDE_RUNTIME_ID}`);
    s.fail(eff, "runner 起不来");
    expect(s.get("agentRuntimes", CLAUDE_RUNTIME_ID).status).toMatchObject({ state: "error", message: expect.stringContaining("runner 起不来") });
    expect(s.try("user", { type: "runtime.probe", payload: { runtimeId: "rt_nope" } })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("安装：Codex 不装；正在装的不再装；结果里的启动命令换成装好的入口，别的设置不动", () => {
    const { s } = setup();
    ensureBuiltin(s);
    expect(s.try("user", { type: "runtime.install", payload: { runtimeId: CODEX_RUNTIME_ID } })).toMatchObject({ ok: false, code: "bad_request" });
    s.run("user", { type: "runtime.install", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID } });
    expect(s.try("user", { type: "runtime.install", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID } })).toMatchObject({ ok: false, code: "conflict" });
    expect(s.one("runtime.install").body.payload).toEqual({ runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, confirmNoChecksum: false });
    s.run("runtime", {
      type: "runtime.install_result",
      payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, ok: true, message: null, launch: { command: "/data/runtimes/dsh/bin/dsh", registryVersion: "0.4.1" } },
    } as CommandBodyInput);
    expect(s.get("agentRuntimes", DEEPSEEK_HARNESS_RUNTIME_ID)).toMatchObject({
      launch: { command: "/data/runtimes/dsh/bin/dsh", args: ["--profile", "acp"], registryVersion: "0.4.1" },
      status: { message: "安装好了" },
    });
    s.run("runtime", { type: "runtime.install_result", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, ok: false, message: "npm ERR! 404" } });
    expect(s.get("agentRuntimes", DEEPSEEK_HARNESS_RUNTIME_ID).status.message).toBe("安装失败：npm ERR! 404");
    expect(s.get("agentRuntimes", DEEPSEEK_HARNESS_RUNTIME_ID).launch?.command).toBe("/data/runtimes/dsh/bin/dsh");
  });
});

describe("runtime.probe_result（第 7 节、9.2）", () => {
  it("记下检测结果和时间；支持的档位按条目的配置算", () => {
    const { s } = setup();
    ensureBuiltin(s);
    probeResult(s, DEEPSEEK_HARNESS_RUNTIME_ID, { version: "0.4.1", models: ["DeepSeek V4"], supportedLevels: ["ask"], capabilities: caps({ steering: "none" }) });
    expect(s.get("agentRuntimes", DEEPSEEK_HARNESS_RUNTIME_ID).status).toMatchObject({
      state: "ready",
      version: "0.4.1",
      models: ["DeepSeek V4"],
      supportedLevels: ["read_only", "workspace_write", "full_access"],
      probedAt: s.now,
    });
  });

  it("版本提示：同一个条目、同一个版本只发一条；不同条目各发各的；没测过的提示同一个条目只发一次", () => {
    const { s } = setup();
    ensureBuiltin(s);
    const id = addAcp(s, "agentv");
    const notes = () => s.state.find("notifications", { kind: "driver_version" });
    probeResult(s, CODEX_RUNTIME_ID, { version: "0.170.0", versionMessage: "Codex 0.170.0 比测试过的新，建议先跑一遍回放测试" });
    probeResult(s, CODEX_RUNTIME_ID, { version: "0.170.0", versionMessage: "Codex 0.170.0 比测试过的新，建议先跑一遍回放测试" });
    expect(notes().map((n) => n.title)).toEqual(["Codex 版本 0.170.0"]);
    probeResult(s, id, { version: "0.170.0", versionMessage: "这个智能体没有在 OpenDots 里测试过" });
    probeResult(s, id, { version: "0.171.0", versionMessage: "这个智能体没有在 OpenDots 里测试过" });
    expect(notes().map((n) => n.title)).toEqual(["Codex 版本 0.170.0", "agentv 版本 0.170.0"]);
    expect(notes()[1]!.id).toBe(`ntf:driver_version:${id}:0.170.0`);
    // 老的探测（system.status）和条目的检测共用一份去重。
    s.run("runtime", { type: "system.status", payload: { codex: { version: "0.170.0", versionMessage: "x" } } });
    expect(notes()).toHaveLength(2);
  });

  it("代理记下上游 401：用密钥的条目标为 needs_auth，别的照旧", () => {
    const { s } = setup();
    ensureBuiltin(s);
    enableClaude(s);
    s.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: CLAUDE_RUNTIME_ID, status: { state: "error" }, reason: "upstream_auth" } } as CommandBodyInput);
    expect(s.get("agentRuntimes", CLAUDE_RUNTIME_ID).status).toMatchObject({ state: "needs_auth", models: ["claude-sonnet-4-5", "claude-opus-4-1"] });
    const r = s.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: CODEX_RUNTIME_ID, status: { state: "error" }, reason: "upstream_auth" } } as CommandBodyInput);
    expect(r.events.map((e) => e.type)).toEqual(["timer.skipped"]);
  });

  it("条目已经删了：只记一笔", () => {
    const { s } = setup();
    const r = probeResult(s, "rt_gone", {});
    expect(r.events.map((e) => e.type)).toEqual(["timer.skipped"]);
  });
});

describe("老 Agent 和条目（第 15 节第 13 条）", () => {
  it("没补齐内置条目也能照旧派 Codex（unknown 不挡）", () => {
    const { s, dotId, rootWs } = setup();
    const r = spawn(s, dotId, rootWs);
    expect(r.status).toBe("starting");
    expect(boot(s, r.agentId).status).toBe("running");
    expect(s.state.find("agentRuntimes", {})).toHaveLength(0);
  });
});
