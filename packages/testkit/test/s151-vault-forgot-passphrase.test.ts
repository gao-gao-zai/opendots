// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 151（m5-spec 9.11）：忘了口令。
// 口令模式重启后锁定 → 网页上"忘了口令"：确认文字要对，放弃已保存的密钥，换新主密钥（默认模式）→ 接着启动 →
// 密钥没了；用到它的 dsh 条目进 needs_auth，派活被拒、说明原因；收件箱有一条通知，列出要重新录入的地方 →
// 重新录入密钥、重新检测 → 条目回到 ready，派出的 Agent 经代理调假上游（127.0.0.1）用的是新录入的密钥。
import { createServer, type Server } from "node:http";
import { afterEach, expect, test } from "vitest";
import { FakeAcp, type Scenario } from "../src/index.ts";
import { DSH, acpApp, acpScenario, enableDsh, processesOf, reach, spawnApproved } from "./m4-acp-helpers.ts";
import { PASS, errorOf, jsonOf, vaultApp, web } from "./m5-vault-helpers.ts";

let s: Scenario | null = null;
let upstream: Server | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
  await new Promise<void>((r) => (upstream ? upstream.close(() => r()) : r()));
  upstream?.closeAllConnections();
  upstream = null;
});

const NEW_KEY = "sk-deepseek-s151-REENTERED-9876543210";

async function fakeUpstream(): Promise<{ url: string; auths: (string | undefined)[] }> {
  const auths: (string | undefined)[] = [];
  const srv = createServer((req, res) => {
    auths.push(req.headers.authorization);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "deepseek-v4-pro", type: "model" }] }));
  });
  upstream = srv;
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("假上游没起来");
  return { url: `http://127.0.0.1:${addr.port}/anthropic`, auths };
}

test("场景 151：忘了口令：重置后密钥没了，条目进 needs_auth、收件箱有通知；重新录入、重新检测后正常", async () => {
  const up = await fakeUpstream();
  const proxyStatuses: number[] = [];
  const fake: FakeAcp = new FakeAcp({
    agent: (ctx) => ({
      prompt: async (t) => {
        const env = ctx.spec.env;
        const r = await fetch(`${env.DEEPSEEK_BASE_URL}/v1/models`, { headers: { authorization: `Bearer ${env.DEEPSEEK_API_KEY}` } });
        await r.arrayBuffer();
        proxyStatuses.push(r.status);
        await t.chunk("调了一次模型接口", "m1");
        await fake.submitReport(ctx.spec.agentId!, { status: "done", summary: "做完了" });
        return "end_turn";
      },
    }),
  });
  s = await acpScenario(fake, { http: true, app: vaultApp() });
  let sc = s;
  await enableDsh(sc, { upstreamUrl: up.url });
  await sc.putSecret("openai", "sk-s151-openai-1111111111");
  await sc.run("user", { type: "settings.update", payload: { patch: { providers: [{ provider: "openai", label: "我的 OpenAI", baseUrl: null, apiKeySecret: "openai" }] } } });
  const w1 = await web(sc);
  expect((await w1("POST", "/vault/passphrase", { passphrase: PASS, acknowledgeLoss: true })).status).toBe(200);

  // 重启：锁定。你忘了口令
  sc = await sc.restart({ app: acpApp(fake, vaultApp()) });
  s = sc;
  expect(sc.app.gate()).toBe("locked");
  const w = await web(sc);
  expect(await jsonOf(await w("GET", "/vault"))).toMatchObject({ mode: "passphrase", state: "locked", secretCount: 2 });
  // 确认文字要是"放弃 2 个密钥"
  const bad = await w("POST", "/vault/reset", { confirmText: "放弃 1 个密钥", mode: "default" });
  expect(bad.status).toBe(400);
  expect((await errorOf(bad)).message).toContain("放弃 2 个密钥");
  const res = await w("POST", "/vault/reset", { confirmText: "放弃 2 个密钥", mode: "default" });
  expect(res.status).toBe(200);
  expect(await jsonOf(res)).toMatchObject({ deleted: ["deepseek", "openai"], vault: { mode: "default", state: "unlocked", secretCount: 0 } });
  await sc.app.whenOpen();
  await sc.settle();
  expect(sc.app.gate()).toBe("open");

  // 密钥没了
  expect(sc.app.vault.reveal("deepseek")).toBeNull();
  expect(sc.app.vault.reveal("openai")).toBeNull();
  expect(sc.app.store.platformState("vault")).toMatchObject({ mode: "default", reason: "reset" });
  // 条目进 needs_auth，写明是哪个密钥
  const rt = sc.get("agentRuntimes", DSH);
  expect(rt.status.state).toBe("needs_auth");
  expect(rt.status.message).toContain("deepseek");
  // 收件箱有一条通知，列出用到被放弃的密钥的地方
  const n = sc.find("notifications", { kind: "vault_reset" });
  expect(n).toHaveLength(1);
  expect(n[0]!.body).toContain("我的 OpenAI");
  expect(n[0]!.body).toContain(rt.name);
  // 派活被拒，说明原因
  const wsId = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  const refused = await sc.dotTool<{ agentId?: string; text?: string }>("agent_spawn", { title: "看一遍", brief: "看一遍。", workspaceId: wsId, preset: "workspace_write", agent: "deepseek-harness" });
  expect(refused.agentId).toBeUndefined();
  expect(JSON.stringify(refused)).toContain("需要登录或配置密钥");

  // 重新录入密钥（网页），再重新检测：回到 ready
  expect((await w("PUT", "/secrets/deepseek", { value: NEW_KEY })).status).toBe(200);
  expect((await w("POST", `/runtimes/${encodeURIComponent(DSH)}/probe`, {})).status).toBe(200);
  await sc.until("dsh 重新检测完", () => sc.get("agentRuntimes", DSH).status.state === "ready");

  // 正常了：派出的 Agent 经代理调上游，上游收到的是新录入的密钥
  const { agentId } = await spawnApproved(sc, { title: "看一遍", brief: "把仓库看一遍。完成后用 submit_report 汇报。", workspaceId: wsId, preset: "read_only", agent: "deepseek-harness" });
  await reach(sc, "Agent 跑完", () => sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);
  expect(proxyStatuses).toEqual([200]);
  expect(up.auths).toEqual([`Bearer ${NEW_KEY}`]);
  expect(processesOf(fake, agentId)).toHaveLength(1);
});
