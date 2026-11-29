// SPDX-License-Identifier: GPL-3.0-or-later
import { COMMAND_ROUTES, type CommandOutcome } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { makeHarness } from "./test-helpers.ts";

type ErrorJson = { error: { code: string; message: string; details?: { issues: { path: string; message: string }[] } } };

const rejected = (code: string, message = "不行"): ((cmd: { commandId: string }) => CommandOutcome) => (cmd) => ({
  status: "rejected",
  commandId: cmd.commandId,
  code,
  message,
  duplicate: false,
});

describe("命令路由", () => {
  it("请求体 + 路径参数 → 命令，返回 commandId 和 sequence", async () => {
    const h = await makeHarness();
    h.sink.respond = (cmd) => ({ status: "accepted", commandId: cmd.commandId, sequence: 42, result: { ok: 1 }, duplicate: false });
    const res = await h.request("POST", "/api/v1/dots/dot_1/messages", { body: { commandId: "c-1", text: "你好" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ commandId: "c-1", sequence: 42, result: { ok: 1 } });
    expect(h.sink.commands).toEqual([
      {
        commandId: "c-1",
        actor: "user",
        issuedAt: h.clock.now(),
        body: { type: "dot.message.send", payload: { dotId: "dot_1", text: "你好" } },
      },
    ]);
  });

  it("服务端补的字段和路径参数覆盖请求体", async () => {
    const h = await makeHarness();
    await h.request("POST", "/api/v1/agents/ag_1/messages", {
      body: { commandId: "c-2", text: "hi", from: "dot", agentId: "ag_other" },
    });
    expect(h.sink.last?.body).toEqual({
      type: "agent.message.send",
      payload: { agentId: "ag_1", text: "hi", from: "user", mode: "queue" },
    });
    await h.request("POST", "/api/v1/agents/ag_1/stop", { body: { commandId: "c-3", by: "dot" } });
    expect(h.sink.last?.body).toEqual({ type: "agent.stop", payload: { agentId: "ag_1", by: "user", reason: "" } });
    await h.request("POST", "/api/v1/dots/dot_1/pause", { body: { commandId: "c-4" } });
    expect(h.sink.last?.body).toEqual({ type: "dot.pause", payload: { dotId: "dot_1", reason: "user", dotTurnId: null } });
    await h.request("POST", "/api/v1/requests/req_1/respond", { body: { commandId: "c-5", optionId: "approve" } });
    expect(h.sink.last?.body).toEqual({
      type: "request.respond",
      payload: { requestId: "req_1", by: "user", optionId: "approve", text: null },
    });
  });

  it("全局暂停、继续（m6-spec 4.7）：via 固定成 web，网页冒充不了托盘", async () => {
    const h = await makeHarness();
    await h.request("POST", "/api/v1/platform/pause", { body: { commandId: "c-p1", via: "tray" } });
    expect(h.sink.last).toMatchObject({ actor: "user", body: { type: "platform.pause", payload: { via: "web" } } });
    await h.request("POST", "/api/v1/platform/resume", { headers: { "Idempotency-Key": "c-p2" } });
    expect(h.sink.last).toMatchObject({ actor: "user", body: { type: "platform.resume", payload: { via: "web" } } });
  });

  it("路径参数按 URL 解码", async () => {
    const h = await makeHarness();
    await h.request("DELETE", `/api/v1/secrets/${encodeURIComponent("my key")}`, { headers: { "Idempotency-Key": "c-6" } });
    expect(h.sink.last?.body).toEqual({ type: "secret.delete", payload: { name: "my key" } });
  });

  it("没有请求体时 commandId 用 Idempotency-Key；都没有返回 400", async () => {
    const h = await makeHarness();
    const ok = await h.request("DELETE", "/api/v1/workspaces/ws_1", { headers: { "Idempotency-Key": "idem-1" } });
    expect(ok.status).toBe(200);
    expect(h.sink.last).toMatchObject({ commandId: "idem-1", body: { type: "workspace.remove", payload: { workspaceId: "ws_1" } } });
    // 请求体里的优先
    await h.request("POST", "/api/v1/dots/dot_1/resume", { body: { commandId: "body-id" }, headers: { "Idempotency-Key": "hdr" } });
    expect(h.sink.last?.commandId).toBe("body-id");
    const missing = await h.request("DELETE", "/api/v1/workspaces/ws_1");
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as ErrorJson).error.code).toBe("bad_request");
    const bad = await h.request("POST", "/api/v1/dots/dot_1/resume", { body: { commandId: 5 } });
    expect(bad.status).toBe(400);
    expect(h.sink.commands).toHaveLength(2);
  });

  it("请求体不是 JSON 对象返回 400", async () => {
    const h = await makeHarness();
    expect((await h.request("POST", "/api/v1/dots", { body: "{not json" })).status).toBe(400);
    expect((await h.request("POST", "/api/v1/dots", { body: [1, 2] })).status).toBe(400);
    expect((await h.request("POST", "/api/v1/dots", { body: "null" })).status).toBe(400);
    expect(h.sink.commands).toHaveLength(0);
  });

  it("请求体太大返回 413", async () => {
    const h = await makeHarness();
    const res = await h.request("POST", "/api/v1/dots/dot_1/messages", { body: { commandId: "big", text: "x".repeat(5 * 1024 * 1024) } });
    expect(res.status).toBe(413);
    expect(((await res.json()) as ErrorJson).error.code).toBe("bad_request");
    expect(h.sink.commands).toHaveLength(0);
  });

  it("校验不过返回 400 和字段路径，不提交", async () => {
    const h = await makeHarness();
    const res = await h.request("POST", "/api/v1/dots/dot_1/messages", { body: { commandId: "c-7", text: "" } });
    expect(res.status).toBe(400);
    const j = (await res.json()) as ErrorJson;
    expect(j.error.code).toBe("bad_request");
    expect(j.error.details?.issues.map((i) => i.path)).toEqual(["text"]);
    const res2 = await h.request("POST", "/api/v1/projects", { body: { commandId: "c-8", name: "x" } });
    expect(res2.status).toBe(400);
    expect(((await res2.json()) as ErrorJson).error.details?.issues.map((i) => i.path)).toContain("rootPath");
    expect(h.sink.commands).toHaveLength(0);
  });

  it("被拒绝的命令按错误码给 HTTP 状态", async () => {
    const h = await makeHarness();
    const cases: [string, number, string][] = [
      ["bad_request", 400, "bad_request"],
      ["not_found", 404, "not_found"],
      ["forbidden", 403, "forbidden"],
      ["conflict", 409, "conflict"],
      ["rejected", 409, "rejected"],
      ["invalid_state", 409, "invalid_state"],
      ["limit_exceeded", 409, "limit_exceeded"],
      ["internal", 500, "internal"],
      ["something_else", 409, "rejected"],
    ];
    for (const [code, status, outCode] of cases) {
      h.sink.respond = rejected(code, `原因 ${code}`);
      const res = await h.request("POST", "/api/v1/agents/ag_1/interrupt", { body: { commandId: `c-${code}` } });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error: { code: outCode, message: `原因 ${code}` } });
    }
  });

  it("命令队列出错返回 500", async () => {
    const errors: string[] = [];
    const h = await makeHarness({ logger: { warn: () => {}, error: (m) => errors.push(m) } });
    h.sink.respond = () => {
      throw new Error("boom");
    };
    const res = await h.request("POST", "/api/v1/agents/ag_1/interrupt", { body: { commandId: "c-9" } });
    expect(res.status).toBe(500);
    expect(((await res.json()) as ErrorJson).error.code).toBe("internal");
    expect(errors).toHaveLength(1);
  });

  it("PATCH /settings 和 PATCH /projects/:id", async () => {
    const h = await makeHarness();
    await h.request("PATCH", "/api/v1/settings", { body: { commandId: "c-10", patch: { maxConcurrentAgents: 2 } } });
    expect(h.sink.last?.body).toEqual({ type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
    await h.request("PATCH", "/api/v1/projects/prj_1", { body: { commandId: "c-11", name: "新名字" } });
    expect(h.sink.last?.body).toEqual({ type: "project.update", payload: { projectId: "prj_1", name: "新名字" } });
  });

  it("登记项目前探测目录", async () => {
    const probed: string[] = [];
    const h = await makeHarness({
      probeProject: async (root) => {
        probed.push(root);
        return { isGitRepo: true, defaultBranch: "trunk" };
      },
    });
    await h.request("POST", "/api/v1/projects", { body: { commandId: "c-12", name: "p", rootPath: "/src/p", isGitRepo: false } });
    expect(probed).toEqual(["/src/p"]);
    expect(h.sink.last?.body).toMatchObject({
      type: "project.create",
      payload: { name: "p", rootPath: "/src/p", isGitRepo: true, defaultBranch: "trunk", copyIgnoredFiles: [] },
    });
  });

  it("登记服务器上的项目（m7-spec 2.4）：按机器探测，路径换成 realpath 以后的；有问题（git 太旧等）就 400，不提交", async () => {
    const probed: [string, string | null][] = [];
    const h = await makeHarness({
      probeProject: async (root, machineId) => {
        probed.push([root, machineId]);
        if (root === "/srv/old") return { isGitRepo: true, defaultBranch: "main", rootPath: root, problem: "服务器 gpu1 上的 git 是 2.34.1，要 2.38.0 以上才能登记项目" };
        return { isGitRepo: true, defaultBranch: "dev", rootPath: "/data/real/p" };
      },
    });
    await h.request("POST", "/api/v1/projects", { body: { commandId: "c-r1", name: "p", rootPath: "/srv/link/p", machineId: "mch_1" } });
    expect(probed).toEqual([["/srv/link/p", "mch_1"]]);
    expect(h.sink.last?.body).toMatchObject({ type: "project.create", payload: { rootPath: "/data/real/p", machineId: "mch_1", isGitRepo: true, defaultBranch: "dev" } });
    const n = h.sink.commands.length;
    const bad = await h.request("POST", "/api/v1/projects", { body: { commandId: "c-r2", name: "q", rootPath: "/srv/old", machineId: "mch_1" } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as ErrorJson).error.message).toMatch(/2\.38\.0 以上/);
    expect(h.sink.commands.length).toBe(n);
    // 本机的项目：machineId 为 null，路径不改
    await h.request("POST", "/api/v1/projects", { body: { commandId: "c-r3", name: "l", rootPath: "/home/me/l" } });
    expect(probed.at(-1)).toEqual(["/home/me/l", null]);
    expect(h.sink.last?.body).toMatchObject({ payload: { rootPath: "/home/me/l" } });
  });

  it("改设置前按 checkSettingsPatch 核对本机路径（m2-spec 4.6）：有理由就 400，不提交", async () => {
    const seen: unknown[] = [];
    const h = await makeHarness({
      checkSettingsPatch: (patch) => {
        seen.push(patch);
        const dirs = (patch as { info?: { allowedDirs?: string[] } }).info?.allowedDirs ?? [];
        return dirs.includes("/") ? "不能允许读文件系统根" : null;
      },
    });
    const bad = await h.request("PATCH", "/api/v1/settings", { body: { commandId: "c-s1", patch: { info: { allowedDirs: ["/"] } } } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as ErrorJson).error.message).toBe("不能允许读文件系统根");
    expect(h.sink.commands).toEqual([]);
    const ok = await h.request("PATCH", "/api/v1/settings", { body: { commandId: "c-s2", patch: { info: { allowedDirs: ["/srv/docs"] } } } });
    expect(ok.status).toBe(200);
    expect(h.sink.last?.body).toEqual({ type: "settings.update", payload: { patch: { info: { allowedDirs: ["/srv/docs"] } } } });
    expect(seen).toEqual([{ info: { allowedDirs: ["/"] } }, { info: { allowedDirs: ["/srv/docs"] } }]);
  });

  it("没接 checkSettingsPatch 时照 M1 直接提交", async () => {
    const h = await makeHarness();
    const res = await h.request("PATCH", "/api/v1/settings", { body: { commandId: "c-s3", patch: { maxConcurrentAgents: 3 } } });
    expect(res.status).toBe(200);
    expect(h.sink.last?.body).toEqual({ type: "settings.update", payload: { patch: { maxConcurrentAgents: 3 } } });
  });

  it("COMMAND_ROUTES 里的每条路由都注册了", async () => {
    const h = await makeHarness();
    for (const r of COMMAND_ROUTES) {
      const path = r.path.replace(/:([a-z]+)/gi, "x");
      const res = await h.request(r.method, `/api/v1${path}`, { headers: { "Idempotency-Key": `k-${r.command}` } });
      const text = await res.text();
      expect(text, `${r.method} ${r.path}`).not.toContain("没有这个接口");
    }
  });
});

describe("密钥", () => {
  it("PUT /secrets/:name 先加密再提交，不回显值", async () => {
    const h = await makeHarness();
    const res = await h.request("PUT", "/api/v1/secrets/OPENAI_API_KEY", { body: { commandId: "s-1", value: "sk-very-secret" } });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("sk-very-secret");
    expect(h.vault.encrypted).toEqual(["sk-very-secret"]);
    expect(h.sink.last?.body).toEqual({
      type: "secret.put",
      payload: { name: "OPENAI_API_KEY", ciphertext: "ct-1", nonce: "nonce-1" },
    });
    expect(JSON.stringify(h.sink.commands)).not.toContain("sk-very-secret");
  });

  it("没有 value 返回 400，错误里不带请求体", async () => {
    const h = await makeHarness();
    for (const body of [{ commandId: "s-2" }, { commandId: "s-3", value: "" }, { commandId: "s-4", value: 12 }]) {
      const res = await h.request("PUT", "/api/v1/secrets/K", { body });
      expect(res.status).toBe(400);
    }
    expect(h.vault.encrypted).toEqual([]);
    expect(h.sink.commands).toHaveLength(0);
  });

  it("被拒绝时错误里也不带值", async () => {
    const h = await makeHarness();
    h.sink.respond = rejected("bad_request", "密钥名不合法");
    const res = await h.request("PUT", "/api/v1/secrets/bad%20name", { body: { commandId: "s-5", value: "hunter2" } });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("hunter2");
  });
});

describe("清除泄露内容", () => {
  it("先改写，再把报告随 secret.purge_leak 提交", async () => {
    const calls: unknown[] = [];
    const h = await makeHarness({
      purgeLeak: async (commandId, input) => {
        calls.push({ commandId, ...input });
        return { rewrittenEvents: 3 };
      },
    });
    const res = await h.request("POST", "/api/v1/maintenance/purge-leak", {
      body: { commandId: "p-1", values: ["leaked"], secretNames: ["K"] },
    });
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ commandId: "p-1", values: ["leaked"], secretNames: ["K"] }]);
    expect(h.sink.last?.body).toEqual({
      type: "secret.purge_leak",
      payload: { values: [], secretNames: ["K"], report: { rewrittenEvents: 3, valueCount: 1 } },
    });
  });

  it("同一命令重试时不再改写", async () => {
    const calls: unknown[] = [];
    const h = await makeHarness({ purgeLeak: async (_id, i) => calls.push(i) });
    h.store.receipts.set("p-2", {
      commandId: "p-2",
      commandType: "secret.purge_leak",
      status: "accepted",
      resultSequence: 9,
      result: null,
      error: null,
    });
    const res = await h.request("POST", "/api/v1/maintenance/purge-leak", { body: { commandId: "p-2", values: ["v"] } });
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect(h.sink.last?.body).toMatchObject({ type: "secret.purge_leak", payload: { values: [], secretNames: [], report: { valueCount: 1 } } });
  });

  it("改写过的命令提交完（被接受或被拒绝）告诉 Dot 运行时了结；没改写的不告诉", async () => {
    const settled: string[] = [];
    const h = await makeHarness({
      purgeLeak: async (commandId) => (commandId === "p-skip" ? null : { rewrittenEvents: 1 }),
      purgeSettled: (commandId) => {
        // 提交之后才了结（被接受时 leak.purged 已经在提交时处理过）。
        expect(h.sink.commands.at(-1)?.commandId).toBe(commandId);
        settled.push(commandId);
      },
    });
    expect((await h.request("POST", "/api/v1/maintenance/purge-leak", { body: { commandId: "p-ok", values: ["v"] } })).status).toBe(200);
    h.sink.respond = rejected("bad_request", "不行");
    expect((await h.request("POST", "/api/v1/maintenance/purge-leak", { body: { commandId: "p-bad", values: ["v"] } })).status).toBe(400);
    h.sink.respond = (cmd) => ({ status: "accepted", commandId: cmd.commandId, sequence: 7, result: null, duplicate: false });
    // 排上队之后发现同一命令已经改写过：purgeLeak 返回 null，不了结别人的记录。
    expect((await h.request("POST", "/api/v1/maintenance/purge-leak", { body: { commandId: "p-skip", values: ["v"] } })).status).toBe(200);
    expect(settled).toEqual(["p-ok", "p-bad"]);
  });

  it("参数不对返回 400，不改写", async () => {
    const calls: unknown[] = [];
    const h = await makeHarness({ purgeLeak: async (_id, i) => calls.push(i) });
    expect((await h.request("POST", "/api/v1/maintenance/purge-leak", { body: { commandId: "p-3" } })).status).toBe(400);
    expect((await h.request("POST", "/api/v1/maintenance/purge-leak", { body: { commandId: "p-4", values: "x" } })).status).toBe(400);
    expect(
      (await h.request("POST", "/api/v1/maintenance/purge-leak", { body: { commandId: "p-5", secretNames: [1] } })).status,
    ).toBe(400);
    expect(calls).toEqual([]);
    expect(h.sink.commands).toHaveLength(0);
  });
});
