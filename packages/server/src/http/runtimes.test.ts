// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体条目的接口（m4-spec 11.1）：列表、详情、加改删、重新检测、安装都转成命令；/system 带条目摘要；
// 官方 ACP 注册表后台缓存 10 分钟（注入假的拉取函数，不连网）；OpenAPI 里有这些路由。
import { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, type AgentRuntime } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { buildOpenApiDocument } from "./openapi.ts";
import { ACP_REGISTRY_TTL_MS, createAcpRegistryCache } from "./runtimes.ts";
import { FakeClock, makeHarness, type Harness } from "./test-helpers.ts";

const T = (min: number) => new Date(Date.parse("2026-11-18T00:00:00.000Z") + min * 60_000).toISOString();

async function withRuntimes(): Promise<Harness> {
  const h = await makeHarness();
  h.store.append({ type: "runtime.updated", payload: fx.agentRuntime({ id: "rt:acp:local-1", createdAt: T(5) }) });
  h.store.append({ type: "runtime.updated", payload: fx.agentRuntime({ id: CODEX_RUNTIME_ID, kind: "codex", name: "Codex", source: "builtin", launch: null, createdAt: T(0), status: { state: "ready", version: "0.169.0" } }) });
  h.store.append({
    type: "runtime.updated",
    payload: fx.agentRuntime({ id: CLAUDE_RUNTIME_ID, kind: "claude", name: "Claude", source: "builtin", launch: null, enabled: false, claude: { auth: "subscription" }, createdAt: T(1) }),
  });
  return h;
}

describe("外部智能体条目的读接口", () => {
  it("GET /runtimes：内置的在前（还没补齐的也列出），其余按建立时间排；GET /runtimes/:id 支持编码过的编号；没有的 404", async () => {
    const h = await withRuntimes();
    const list = await h.request("GET", "/api/v1/runtimes");
    expect(list.status).toBe(200);
    const body = (await list.json()) as { items: { id: string; status: { state: string } }[]; nextCursor: null };
    expect(body.items.map((r) => r.id)).toEqual([CODEX_RUNTIME_ID, CLAUDE_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, "rt:acp:local-1"]);
    expect(body.nextCursor).toBeNull();

    const one = await h.request("GET", `/api/v1/runtimes/${encodeURIComponent(CLAUDE_RUNTIME_ID)}`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as { kind: string }).kind).toBe("claude");
    expect((await h.request("GET", "/api/v1/runtimes/rt:acp:local-1")).status).toBe(200);
    // 还没补齐的内置条目也取得到（默认的样子）
    const dsh = await h.request("GET", `/api/v1/runtimes/${encodeURIComponent(DEEPSEEK_HARNESS_RUNTIME_ID)}`);
    expect(dsh.status).toBe(200);
    expect(((await dsh.json()) as AgentRuntime).source).toBe("builtin");
    expect((await h.request("GET", "/api/v1/runtimes/rt:acp:nope")).status).toBe(404);
  });

  it("要先配对", async () => {
    const h = await withRuntimes();
    expect((await h.request("GET", "/api/v1/runtimes", { cookie: null })).status).toBe(401);
    expect((await h.request("GET", "/api/v1/acp-registry", { cookie: null })).status).toBe(401);
  });

  it("GET /system 带所有条目和检测结果（systemInfo 没给时由读模型补）", async () => {
    const h = await withRuntimes();
    const res = await h.request("GET", "/api/v1/system");
    const info = (await res.json()) as { version: string; runtimes: AgentRuntime[] };
    expect(info.version).toBe("0.1.0");
    expect(info.runtimes.map((r) => [r.id, r.kind, r.enabled, r.status.state, r.status.version])).toEqual([
      [CODEX_RUNTIME_ID, "codex", true, "ready", "0.169.0"],
      [CLAUDE_RUNTIME_ID, "claude", false, "unknown", null],
      [DEEPSEEK_HARNESS_RUNTIME_ID, "acp", false, "unknown", null],
      ["rt:acp:local-1", "acp", true, "unknown", null],
    ]);
  });
});

describe("外部智能体条目的写接口（转成命令）", () => {
  it("加、改、删、重新检测、安装", async () => {
    const h = await withRuntimes();
    const create = await h.request("POST", "/api/v1/runtimes", {
      body: { commandId: "c1", kind: "acp", source: "local", name: "我的智能体", launch: { command: "/usr/local/bin/agent", args: ["--acp"] } },
    });
    expect(create.status).toBe(200);
    expect(h.sink.last).toMatchObject({
      commandId: "c1",
      actor: "user",
      body: { type: "runtime.create", payload: { kind: "acp", source: "local", name: "我的智能体", launch: { command: "/usr/local/bin/agent", args: ["--acp"] } } },
    });

    await h.request("PATCH", `/api/v1/runtimes/${encodeURIComponent(CLAUDE_RUNTIME_ID)}`, { body: { commandId: "c2", enabled: true } });
    expect(h.sink.last?.body).toEqual({ type: "runtime.update", payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true } });

    await h.request("DELETE", "/api/v1/runtimes/rt:acp:local-1", { headers: { "Idempotency-Key": "c3" } });
    expect(h.sink.last).toMatchObject({ commandId: "c3", body: { type: "runtime.delete", payload: { runtimeId: "rt:acp:local-1" } } });

    await h.request("POST", "/api/v1/runtimes/rt:acp:local-1/probe", { headers: { "Idempotency-Key": "c4" } });
    expect(h.sink.last).toMatchObject({ commandId: "c4", body: { type: "runtime.probe", payload: { runtimeId: "rt:acp:local-1" } } });

    await h.request("POST", "/api/v1/runtimes/rt:acp:local-1/install", { body: { commandId: "c5", confirmNoChecksum: true } });
    expect(h.sink.last?.body).toEqual({ type: "runtime.install", payload: { runtimeId: "rt:acp:local-1", confirmNoChecksum: true } });
    await h.request("POST", "/api/v1/runtimes/rt:acp:local-1/install", { headers: { "Idempotency-Key": "c6" } });
    expect(h.sink.last?.body).toEqual({ type: "runtime.install", payload: { runtimeId: "rt:acp:local-1", confirmNoChecksum: false } });
  });

  it("参数不对 400，不提交", async () => {
    const h = await withRuntimes();
    const res = await h.request("POST", "/api/v1/runtimes", { body: { commandId: "bad", kind: "codex", source: "local", name: "x" } });
    expect(res.status).toBe(400);
    expect(h.sink.commands).toEqual([]);
  });

  it("决策函数拒绝的照常回错误码", async () => {
    const h = await withRuntimes();
    h.sink.respond = (cmd) => ({ status: "rejected", commandId: cmd.commandId, code: "invalid_state", message: "内置的条目不能删", duplicate: false });
    const res = await h.request("DELETE", `/api/v1/runtimes/${encodeURIComponent(CODEX_RUNTIME_ID)}`, { headers: { "Idempotency-Key": "d1" } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("内置的条目不能删");
  });
});

describe("官方 ACP 注册表（缓存 10 分钟）", () => {
  it("没接上时 404", async () => {
    const h = await makeHarness();
    expect((await h.request("GET", "/api/v1/acp-registry")).status).toBe(404);
  });

  it("同时来的请求共用一次拉取；10 分钟内用缓存；过期再拉；拉取失败不缓存、回 409 带原因", async () => {
    const clock = new FakeClock();
    let fetches = 0;
    let fail = false;
    const release: (() => void)[] = [];
    const cache = createAcpRegistryCache({
      fetchRegistry: async () => {
        fetches += 1;
        if (fail) throw new Error("ECONNRESET");
        await new Promise<void>((r) => release.push(r));
        return [{ id: "gemini", version: `v${fetches}` }];
      },
      nowMs: () => clock.nowMs(),
    });
    const h = await makeHarness({ acpRegistry: cache, clock });
    const a = h.request("GET", "/api/v1/acp-registry");
    const b = h.request("GET", "/api/v1/acp-registry");
    // 等两个请求都进到拉取（第一个拉取挂起）
    await Promise.resolve();
    for (let i = 0; i < 20 && release.length === 0; i++) await new Promise((r) => setImmediate(r));
    expect(release).toHaveLength(1);
    release.shift()!();
    const [ra, rb] = await Promise.all([a, b]);
    expect(((await ra.json()) as { items: unknown[] }).items).toEqual([{ id: "gemini", version: "v1" }]);
    expect(((await rb.json()) as { items: unknown[] }).items).toEqual([{ id: "gemini", version: "v1" }]);
    expect(fetches).toBe(1);

    clock.advance(ACP_REGISTRY_TTL_MS - 1);
    expect(((await (await h.request("GET", "/api/v1/acp-registry")).json()) as { items: unknown[] }).items).toEqual([{ id: "gemini", version: "v1" }]);
    expect(fetches).toBe(1);

    clock.advance(1);
    fail = true;
    const failed = await h.request("GET", "/api/v1/acp-registry");
    expect(failed.status).toBe(409);
    expect(((await failed.json()) as { error: { message: string } }).error.message).toContain("ECONNRESET");
    expect(fetches).toBe(2);

    fail = false;
    const again = h.request("GET", "/api/v1/acp-registry");
    for (let i = 0; i < 20 && release.length === 0; i++) await new Promise((r) => setImmediate(r));
    release.shift()!();
    expect(((await (await again).json()) as { items: unknown[] }).items).toEqual([{ id: "gemini", version: "v3" }]);
    expect(fetches).toBe(3);
  });
});

describe("经代理的用量（m4-spec 9.2 第 6 条）", () => {
  it("GET /agents/:id/model-usage：有用量的给用量，没有的给 null，没有这个 Agent 404", async () => {
    const usage = { requests: 2, inputTokens: 120, outputTokens: 30, cacheCreationInputTokens: 0, cacheReadInputTokens: 50 };
    const h = await makeHarness({ modelUsage: (id) => (id === "ag_1" ? usage : null) });
    h.store.append({ type: "agent.updated", payload: fx.agent({ id: "ag_1" }) });
    h.store.append({ type: "agent.updated", payload: fx.agent({ id: "ag_2" }) });
    const one = await h.request("GET", "/api/v1/agents/ag_1/model-usage");
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ agentId: "ag_1", usage });
    expect(await (await h.request("GET", "/api/v1/agents/ag_2/model-usage")).json()).toEqual({ agentId: "ag_2", usage: null });
    expect((await h.request("GET", "/api/v1/agents/ag_9/model-usage")).status).toBe(404);
    // Agent 详情接口不受影响
    expect((await h.request("GET", "/api/v1/agents/ag_1")).status).toBe(200);
  });
});

describe("最近一次安装的结果（m4-spec 4.7）", () => {
  it("GET /runtimes/:id/install：有结果的给结果（带 needsChecksumConfirm），没装过的 null，没有的条目 404", async () => {
    const last = { ok: false, message: "这个包没有校验和，要你确认", needsChecksumConfirm: true, finishedAt: T(3) };
    const h = await makeHarness({ lastInstall: (id) => (id === "rt:acp:local-1" ? last : null) });
    h.store.append({ type: "runtime.updated", payload: fx.agentRuntime({ id: "rt:acp:local-1", createdAt: T(5) }) });
    const one = await h.request("GET", "/api/v1/runtimes/rt%3Aacp%3Alocal-1/install");
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ runtimeId: "rt:acp:local-1", last });
    // 还没补齐的内置条目也认
    expect(await (await h.request("GET", `/api/v1/runtimes/${encodeURIComponent(DEEPSEEK_HARNESS_RUNTIME_ID)}/install`)).json()).toEqual({
      runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
      last: null,
    });
    expect((await h.request("GET", "/api/v1/runtimes/rt%3Aacp%3Anope/install")).status).toBe(404);
  });
});

describe("OpenAPI 里的条目接口", () => {
  type Op = { parameters?: { name: string; in: string }[]; requestBody?: unknown; responses: Record<string, { content?: Record<string, { schema: unknown }> }> };
  const doc = buildOpenApiDocument() as unknown as {
    paths: Record<string, Record<string, Op>>;
    components: { schemas: Record<string, { required?: string[]; properties?: Record<string, unknown> }> };
  };

  it("读写路由都有，指向 AgentRuntime；/system 带 runtimes", () => {
    expect(Object.keys(doc.paths["/runtimes"] ?? {}).sort()).toEqual(["get", "post"]);
    expect(Object.keys(doc.paths["/runtimes/{id}"] ?? {}).sort()).toEqual(["delete", "get", "patch"]);
    expect(Object.keys(doc.paths["/runtimes/{id}/probe"] ?? {})).toEqual(["post"]);
    expect(Object.keys(doc.paths["/runtimes/{id}/install"] ?? {}).sort()).toEqual(["get", "post"]);
    expect(Object.keys(doc.paths["/acp-registry"] ?? {})).toEqual(["get"]);
    expect(Object.keys(doc.paths["/agents/{id}/model-usage"] ?? {})).toEqual(["get"]);
    expect(doc.paths["/runtimes/{id}"]?.get?.responses["200"]?.content?.["application/json"]?.schema).toEqual({ $ref: "#/components/schemas/AgentRuntime" });
    expect(doc.components.schemas.AgentRuntime?.required).toEqual(expect.arrayContaining(["id", "kind", "status"]));
    const system = doc.paths["/system"]?.get?.responses["200"]?.content?.["application/json"]?.schema as { required?: string[]; properties?: Record<string, unknown> };
    expect(system.required).toContain("runtimes");
    expect(system.properties?.runtimes).toMatchObject({ type: "array" });
  });
});
