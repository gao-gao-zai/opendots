// SPDX-License-Identifier: GPL-3.0-or-later
// 开会话、启动参数、档位、平台要求放哪、汇报服务预检、恢复（m4-spec 4.2、4.3、4.4、4.8、3.2、3.7），全部对着假智能体跑。
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import { AcpOpenError } from "./errors.ts";
import { AcpLevelError } from "./launch.ts";
import { dshLikeCapabilities } from "./testing/fake-agent.ts";
import { Recorder, dshRuntime, genericRuntime, harness, sessionInput, tempDir } from "./testing/harness.ts";

let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ dir, cleanup } = await tempDir());
});
afterEach(async () => {
  await cleanup();
});

describe("内置 dsh 的启动（m4-spec 4.2、4.8）", () => {
  it("启动目录是清空的 launch，home 里写 patch 和 AGENTS.md，删掉凭据文件；环境变量按种类补，去掉 TMPDIR", async () => {
    const stateDir = join(dir, "agents", "abc123");
    await mkdir(join(stateDir, "launch"), { recursive: true });
    await writeFile(join(stateDir, "launch", ".env"), "DEEPSEEK_API_KEY=sk-real\n");
    await mkdir(join(stateDir, "home"), { recursive: true });
    await writeFile(join(stateDir, "home", ".credentials.yaml"), "apiKey: sk-real\n");
    await writeFile(join(stateDir, "home", ".env"), "DEEPSEEK_API_KEY=sk-real\n");

    const h = harness(dshRuntime());
    const s = await h.driver.openSession(sessionInput(stateDir, { preset: "workspace_write" }));
    const spec = h.pm.spawns[0]!;
    // JS 入口用附带的 node 跑；launcher 参数在前，--patch 指向 home 里的配置。
    expect(spec.command).toBe("/opt/opendots/node");
    expect(spec.args).toEqual([
      "/data/acp/dsh/0.2.2-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js",
      "--profile",
      "acp",
      "--patch",
      join(stateDir, "home", "opendots-patch.yml"),
    ]);
    expect(spec.cwd).toBe(join(stateDir, "launch"));
    expect(spec.owner).toEqual({ kind: "agent", id: "agt_test" });
    expect(spec.generation).toBe(1);
    expect(existsSync(join(stateDir, "launch", ".env"))).toBe(false);
    expect(existsSync(join(stateDir, "home", ".credentials.yaml"))).toBe(false);
    expect(existsSync(join(stateDir, "home", ".env"))).toBe(false);

    expect(spec.env).toMatchObject({
      PATH: "/usr/bin:/bin",
      HOME: "/home/someone",
      DSH_HOME: join(stateDir, "home"),
      DSH_AGENTS_HOME: join(stateDir, "home"),
      DSH_PERMISSION_MODE: "workspace-write",
      DSH_TELEMETRY_DISABLED: "1",
      DEEPSEEK_API_KEY: "proxy-token-1",
      DEEPSEEK_BASE_URL: "http://127.0.0.1:4777/p/rt:acp:deepseek-harness",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
    expect(spec.env.TMPDIR).toBeUndefined();

    const patch = await readFile(join(stateDir, "home", "opendots-patch.yml"), "utf8");
    expect(patch).toContain("- id: tool-web\n  disabled: true");
    expect(patch).toContain("- id: approval\n  config:\n    policy: ask");
    expect(patch).toContain("- id: session-telemetry-otel\n  disabled: true");
    expect(await readFile(join(stateDir, "home", "AGENTS.md"), "utf8")).toBe("交回汇报时调用 submit_report。\n");
    expect(s.nativeThreadId).toMatch(/fake-acp-session$/);
  });

  it.each([
    ["read_only", "read-only", "never"],
    ["workspace_write", "workspace-write", "ask"],
    ["full_access", "danger-full-access", "never"],
    ["ask", "read-only", "never"],
  ] as const)("档位 %s → DSH_PERMISSION_MODE=%s，审批策略 %s（m4-spec 3.2）", async (preset, mode, policy) => {
    const h = harness(dshRuntime());
    await h.driver.openSession(sessionInput(dir, { preset }));
    expect(h.pm.spawns[0]!.env.DSH_PERMISSION_MODE).toBe(mode);
    expect(await readFile(join(dir, "home", "opendots-patch.yml"), "utf8")).toContain(`policy: ${policy}`);
  });

  it("平台要求写进 AGENTS.md，不拼进 prompt，也不用 systemPrompt", async () => {
    const h = harness(dshRuntime(), { prompt: () => "end_turn" });
    const s = await h.driver.openSession(sessionInput(dir));
    const rec = new Recorder().attach(s);
    await s.startTurn({ turnId: "trn_1", text: "修一下测试" });
    await rec.waitFor("turn.terminal");
    const agent = h.pm.lastAgent();
    expect(agent.prompts[0]!.text).toBe("修一下测试");
    expect(agent.newSessions[0]!.systemPrompt).toBeUndefined();
  });

  it("关了代理时地址填上游，密钥由后台按 secretEnv 放好（这里不加令牌）", async () => {
    const h = harness(dshRuntime());
    await h.driver.openSession(sessionInput(dir, { modelApi: null, env: { PATH: "/bin", DEEPSEEK_API_KEY: "sk-from-secret-env" } }));
    const env = h.pm.spawns[0]!.env;
    expect(env.DEEPSEEK_BASE_URL).toBe("https://api.deepseek.com/anthropic");
    expect(env.DEEPSEEK_API_KEY).toBe("sk-from-secret-env");
  });

  it("汇报服务放进 session/new，带这一代的令牌；模型按显示名选、思考强度按值选；session.updated 带显示名", async () => {
    const h = harness(dshRuntime());
    const s = await h.driver.openSession(sessionInput(dir, { model: "DeepSeek-V4-Pro", reasoningEffort: "max" }));
    const rec = new Recorder().attach(s);
    const agent = h.pm.lastAgent();
    expect(agent.newSessions[0]!.cwd).toBe("/work/repo");
    expect(agent.newSessions[0]!.mcpServers).toEqual([
      { type: "http", name: "opendots", url: "http://127.0.0.1:4555/mcp", headers: [{ name: "Authorization", value: "Bearer tok-gen1" }] },
    ]);
    expect(agent.setConfigs).toEqual([
      { configId: "model", value: '{"model":"deepseek-v4-pro"}' },
      { configId: "reasoning_effort", value: "max" },
    ]);
    const ready = await rec.waitFor("session.updated");
    expect(ready).toMatchObject({ status: "ready", nativeThreadId: s.nativeThreadId, model: "DeepSeek-V4-Pro", message: null });
    // 能力按 initialize 推出（m4-spec 6.1）。
    expect(h.driver.capabilities.sessions.resumable).toBe(true);
    expect(h.driver.capabilities.reports.supportsMcp).toBe(true);
    expect(h.driver.capabilities.turns.steering).toBe("none");
  });

  it("找不到指定的模型时写一个说明，不算失败", async () => {
    const h = harness(dshRuntime());
    const s = await h.driver.openSession(sessionInput(dir, { model: "gpt-5" }));
    const rec = new Recorder().attach(s);
    const ready = await rec.waitFor("session.updated");
    expect(ready.model).toBe("DeepSeek-V4-Flash");
    expect(ready.message).toContain("gpt-5");
    expect(rec.items().some((i) => i.type === "notice" && i.text?.includes("gpt-5"))).toBe(true);
    expect(h.pm.lastAgent().setConfigs).toEqual([]);
  });
});

describe("开会话前先探汇报服务（m4-spec 4.3）", () => {
  it("先探汇报服务，再 session/new", async () => {
    const h = harness(dshRuntime());
    await h.driver.openSession(sessionInput(dir));
    expect(h.log).toEqual(["report-check", "session/new"]);
    expect(h.reportChecks).toEqual(["tok-gen1"]);
  });

  it("令牌被拒：不发 session/new，开会话失败并说明原因", async () => {
    const h = harness(dshRuntime(), {}, { report: { ok: false, reason: "unauthorized", message: "汇报服务拒绝了这一代的令牌（HTTP 401）" } });
    const err = await h.driver.openSession(sessionInput(dir)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpOpenError);
    expect((err as Error).message).toContain("HTTP 401");
    expect(h.log).toEqual(["report-check"]);
    expect(h.pm.lastAgent().newSessions).toEqual([]);
    expect(h.pm.lastChild().stdinClosed).toBe(true);
  });

  it("不支持 HTTP MCP 的智能体：不放汇报服务，也不探", async () => {
    const h = harness(genericRuntime(), { capabilities: { loadSession: false, mcpCapabilities: { http: false } } });
    await h.driver.openSession(sessionInput(dir, { preset: "full_access" }));
    expect(h.log).toEqual(["session/new"]);
    expect(h.pm.lastAgent().newSessions[0]!.mcpServers).toEqual([]);
    expect(h.driver.capabilities.reports.supportsMcp).toBe(false);
    expect(h.driver.capabilities.sessions.resumable).toBe(false);
  });

  it("真的连一次：401 是令牌错，连不上是连不上，其他状态码算通", async () => {
    const { createServer } = await import("node:http");
    const { checkReportServer } = await import("./report-check.ts");
    const seen: string[] = [];
    const srv = createServer((req, res) => {
      seen.push(`${req.method} ${req.headers.authorization}`);
      res.statusCode = req.headers.authorization === "Bearer good" ? 400 : 401;
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      expect(await checkReportServer({ name: "opendots", url: `http://127.0.0.1:${port}/mcp`, bearerToken: "good" })).toEqual({ ok: true });
      expect(await checkReportServer({ name: "opendots", url: `http://127.0.0.1:${port}/mcp`, bearerToken: "bad" })).toMatchObject({ ok: false, reason: "unauthorized" });
      expect(seen).toEqual(["POST Bearer good", "POST Bearer bad"]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
    expect(await checkReportServer({ name: "opendots", url: `http://127.0.0.1:${port}/mcp`, bearerToken: "good" })).toMatchObject({
      ok: false,
      reason: "unreachable",
    });
  });
});

describe("协议版本（m4-spec 4.1）", () => {
  it("回的不是 1：开会话失败", async () => {
    const h = harness(dshRuntime(), { protocolVersion: 2 });
    const err = await h.driver.openSession(sessionInput(dir)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpOpenError);
    expect((err as Error).message).toContain("协议版本是 2");
    expect(h.pm.lastAgent().newSessions).toEqual([]);
  });

  it("initialize 声明不提供 fs、terminal，收 notice 和 compaction", async () => {
    const h = harness(dshRuntime());
    await h.driver.openSession(sessionInput(dir));
    const init = h.pm.lastAgent().initializes[0]!;
    expect(init.protocolVersion).toBe(1);
    expect(init.clientCapabilities).toMatchObject({ fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { notices: {}, compaction: {} } });
  });
});

describe("其他 ACP 条目的档位（m4-spec 3.7）", () => {
  it("没配置的档位不支持：不起进程，直接失败，不悄悄放宽", async () => {
    const h = harness(genericRuntime());
    const err = await h.driver.openSession(sessionInput(dir, { preset: "read_only" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpLevelError);
    expect(h.pm.spawns).toEqual([]);
  });

  it("完全访问不用配置；配置了的档位加环境变量、参数，并切到模式", async () => {
    const rt = genericRuntime({
      env: { FAKE_FLAG: "1" },
      levels: { read_only: { modeId: "plan", env: { FAKE_SANDBOX: "ro" }, args: ["--read-only"] } },
    });
    const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] };
    const h = harness(rt, { modes, capabilities: { mcpCapabilities: { http: true } } });
    await h.driver.openSession(sessionInput(dir, { preset: "read_only" }));
    const spec = h.pm.spawns[0]!;
    expect(spec.command).toBe("/usr/local/bin/fake-acp");
    expect(spec.args).toEqual(["acp", "--read-only"]);
    expect(spec.env).toMatchObject({ FAKE_FLAG: "1", FAKE_SANDBOX: "ro" });
    // 其他 ACP 条目保留私有临时目录（m4-spec 9.3、D-170），只有 dsh 不给（D-275）。
    expect(spec.env.TMPDIR).toBe("/data/tmp/agt_test");
    expect(spec.env.DSH_HOME).toBeUndefined();
    expect(h.pm.lastAgent().setModes).toEqual([expect.objectContaining({ modeId: "plan" })]);

    const h2 = harness(rt, { modes, capabilities: { mcpCapabilities: { http: true } } });
    await h2.driver.openSession(sessionInput(dir, { preset: "full_access" }));
    expect(h2.pm.spawns[0]!.args).toEqual(["acp"]);
    expect(h2.pm.lastAgent().setModes).toEqual([]);
  });

  it("配置的模式智能体没有：失败", async () => {
    const rt = genericRuntime({ levels: { workspace_write: { modeId: "auto-edit", env: {}, args: [] } } });
    const h = harness(rt, { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } });
    const err = await h.driver.openSession(sessionInput(dir, { preset: "workspace_write" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpLevelError);
  });

  it("令牌和地址放进条目指定的环境变量", async () => {
    const rt = genericRuntime({}, { modelApi: { upstreamUrl: "https://api.example.com", secretName: "ex", useProxy: true, tokenEnv: "EX_API_KEY", baseUrlEnv: "EX_BASE_URL" } });
    const h = harness(rt);
    await h.driver.openSession(sessionInput(dir, { preset: "full_access" }));
    expect(h.pm.spawns[0]!.env).toMatchObject({ EX_API_KEY: "proxy-token-1", EX_BASE_URL: "http://127.0.0.1:4777/p/rt:acp:deepseek-harness" });
    expect(h.pm.spawns[0]!.env.DEEPSEEK_API_KEY).toBeUndefined();
  });
});

describe("平台要求放哪（m4-spec 4.4）", () => {
  it("声明了 systemPrompt：用 append 传，恢复时重传，prompt 不拼", async () => {
    const caps: acp.AgentCapabilities = { mcpCapabilities: { http: true }, sessionCapabilities: { systemPrompt: {}, resume: {} } };
    const h = harness(genericRuntime(), { capabilities: caps, prompt: () => "end_turn" });
    const s = await h.driver.openSession(sessionInput(dir, { preset: "full_access" }));
    expect(h.pm.lastAgent().newSessions[0]!.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: "交回汇报时调用 submit_report。" }] });
    const rec = new Recorder().attach(s);
    await s.startTurn({ turnId: "trn_1", text: "任务" });
    await rec.waitFor("turn.terminal");
    expect(h.pm.lastAgent().prompts[0]!.text).toBe("任务");
    await h.driver.openSession(sessionInput(dir, { preset: "full_access", generation: 2, resume: { nativeThreadId: s.nativeThreadId } }));
    expect(h.pm.lastAgent().resumes[0]!.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: "交回汇报时调用 submit_report。" }] });
  });

  it("没声明：拼在新会话第一条 prompt 末尾，只拼一次", async () => {
    const h = harness(genericRuntime(), { capabilities: { mcpCapabilities: { http: true } }, prompt: () => "end_turn" });
    const s = await h.driver.openSession(sessionInput(dir, { preset: "full_access" }));
    expect(h.pm.lastAgent().newSessions[0]!.systemPrompt).toBeUndefined();
    const rec = new Recorder().attach(s);
    await s.startTurn({ turnId: "trn_1", text: "任务简报" });
    await rec.waitFor("turn.terminal", (e) => e.turnId === "trn_1");
    await s.startTurn({ turnId: "trn_2", text: "再来" });
    await rec.waitFor("turn.terminal", (e) => e.turnId === "trn_2");
    expect(h.pm.lastAgent().prompts.map((p) => p.text)).toEqual(["任务简报\n\n交回汇报时调用 submit_report。", "再来"]);
    // 用户消息条目记的是原文。
    expect(rec.items().filter((i) => i.type === "user_message").map((i) => i.text)).toEqual(["任务简报", "再来"]);
  });
});

describe("恢复（m4-spec 4.3）", () => {
  it("dsh：session/resume，以自己记的编号为准，重传新一代的令牌，不开新会话，配置重传", async () => {
    const h = harness(dshRuntime());
    const s1 = await h.driver.openSession(sessionInput(dir));
    const sid = s1.nativeThreadId;
    await s1.close();
    const s2 = await h.driver.openSession(
      sessionInput(dir, {
        generation: 2,
        resume: { nativeThreadId: sid },
        model: "DeepSeek-V4-Pro",
        mcpServers: [{ name: "opendots", url: "http://127.0.0.1:4555/mcp", bearerToken: "tok-gen2" }],
      }),
    );
    expect(s2.nativeThreadId).toBe(sid);
    const a2 = h.pm.lastAgent();
    expect(a2.newSessions).toEqual([]);
    expect(a2.resumes).toEqual([
      expect.objectContaining({ sessionId: sid, cwd: "/work/repo", mcpServers: [expect.objectContaining({ headers: [{ name: "Authorization", value: "Bearer tok-gen2" }] })] }),
    ]);
    expect(a2.setConfigs).toEqual([{ configId: "model", value: '{"model":"deepseek-v4-pro"}' }]);
    expect(h.reportChecks).toEqual(["tok-gen1", "tok-gen2"]);
  });

  it("只有 loadSession：用 session/load，load 返回前回放的更新一律丢掉", async () => {
    const caps: acp.AgentCapabilities = { loadSession: true, mcpCapabilities: { http: true } };
    const h = harness(genericRuntime(), {
      capabilities: caps,
      prompt: async (t) => {
        await t.chunk("第一轮的回复", "m1");
        await t.toolCall("t1", "bash", { kind: "execute", rawInput: { command: "ls" } });
        await t.toolUpdate("t1", { status: "completed" });
        await t.usage(100, 1000);
        return "end_turn";
      },
    });
    const s1 = await h.driver.openSession(sessionInput(dir, { preset: "full_access" }));
    const r1 = new Recorder().attach(s1);
    await s1.startTurn({ turnId: "trn_1", text: "一" });
    await r1.waitFor("turn.terminal");
    await s1.close();

    const s2 = await h.driver.openSession(sessionInput(dir, { preset: "full_access", generation: 2, resume: { nativeThreadId: s1.nativeThreadId } }));
    const r2 = new Recorder().attach(s2);
    const a2 = h.pm.lastAgent();
    expect(a2.loads).toHaveLength(1);
    expect(a2.loads[0]!.sessionId).toBe(s1.nativeThreadId);
    // 回放的 4 条全丢了：没有条目、没有用量、没有增量。
    expect((s2 as unknown as { droppedReplayCount: number }).droppedReplayCount).toBe(4);
    expect(r2.of("item.updated")).toEqual([]);
    expect(r2.of("usage.updated")).toEqual([]);
    expect(r2.outputs).toEqual([]);
    expect(r2.of("session.updated")).toHaveLength(1);
  });

  it("既不能 resume 也不能 load：恢复失败", async () => {
    const h = harness(genericRuntime(), { capabilities: { mcpCapabilities: { http: true } } });
    const err = await h.driver.openSession(sessionInput(dir, { preset: "full_access", resume: { nativeThreadId: "s-old" } })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpOpenError);
    expect((err as Error).message).toContain("不能恢复");
  });

  it("session/new 出错：失败并带上原因，关掉标准输入", async () => {
    const h = harness(dshRuntime(), { failNew: new acp.RequestError(-32603, "Internal error", { details: "mcp server unreachable" }) });
    const err = await h.driver.openSession(sessionInput(dir)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AcpOpenError);
    expect((err as Error).message).toContain("mcp server unreachable");
    expect(h.pm.lastChild().stdinClosed).toBe(true);
  });

  it("dsh 的能力在检测前就是已知的", () => {
    const h = harness(dshRuntime());
    expect(h.driver.capabilities.sessions.resumable).toBe(true);
    expect(dshLikeCapabilities().loadSession).toBe(false);
  });
});
