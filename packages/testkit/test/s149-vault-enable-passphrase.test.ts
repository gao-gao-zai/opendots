// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 149（m5-spec 9.7、9.9）：默认 → 口令。
// 有 2 个密钥，一个 dsh 的 Agent 正在经模型接口代理调假上游（127.0.0.1，不出门）；切换过程中（Argon2 卡住、密钥库 busy，
// 以及放开以后重新加密、提交、改名的那一段）代理请求都成功，上游收到的都是真密钥 → 重启后锁定 → 解锁 → 代理照常；
// 改口令要输现在的口令。切换、解锁、改口令都走网页接口。
import { createServer, type Server } from "node:http";
import { afterEach, expect, test } from "vitest";
import { FakeAcp, type Scenario } from "../src/index.ts";
import { DEEPSEEK_SECRET, DSH, acpApp, acpScenario, deferred, enableDsh, processesOf, reach, spawnApproved, worktree } from "./m4-acp-helpers.ts";
import { PASS, PASS2, WRONG, errorOf, holdableArgon2, jsonOf, vaultApp, web } from "./m5-vault-helpers.ts";

let s: Scenario | null = null;
let upstream: Server | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
  await new Promise<void>((r) => (upstream ? upstream.close(() => r()) : r()));
  upstream?.closeAllConnections();
  upstream = null;
});

/** 本机的假模型接口上游：记下收到的认证头，回一个模型列表。 */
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

/** 用这一代的代理令牌调一次代理（和智能体进程一样：地址和令牌都取启动时给它的环境变量）。 */
function callProxy(env: Record<string, string | undefined>): Promise<number> {
  return fetch(`${env.DEEPSEEK_BASE_URL}/v1/models`, { headers: { authorization: `Bearer ${env.DEEPSEEK_API_KEY}` } }).then(async (r) => {
    await r.arrayBuffer();
    return r.status;
  });
}

test("场景 149：默认 → 口令：切换过程中 Agent 经代理的请求都成功；重启后锁定，解锁后代理照常；改口令要现在的口令", async () => {
  const up = await fakeUpstream();
  const holder = holdableArgon2();
  const inTurn = deferred();
  const midSwitch = deferred();
  const midDone = deferred();
  const agentStatuses: number[] = [];
  let n = 0;
  const fake: FakeAcp = new FakeAcp({
    agent: (ctx) => ({
      prompt: async (t) => {
        n += 1;
        const env = ctx.spec.env;
        agentStatuses.push(await callProxy(env));
        if (n === 1) {
          // 第一轮跑到一半：等测试开始切换，切换途中再调一次
          inTurn.resolve();
          await midSwitch.promise;
          agentStatuses.push(await callProxy(env));
          midDone.resolve();
        }
        await t.chunk(`第 ${n} 轮调了模型接口`, `m${n}`);
        await fake.submitReport(ctx.spec.agentId!, { status: "done", summary: `第 ${n} 轮做完了` });
        return "end_turn";
      },
    }),
  });
  s = await acpScenario(fake, { http: true, app: vaultApp({ argon2: holder.argon2 }) });
  let sc = s;
  // 两个密钥：dsh 用的 deepseek，另一个 openai
  await sc.putSecret("openai", "sk-s149-openai-1111111111");
  await enableDsh(sc, { upstreamUrl: up.url });
  const wsId = await worktree(sc, "vault");
  const { agentId } = await spawnApproved(sc, { title: "看一遍", brief: "把仓库看一遍。完成后用 submit_report 汇报。", workspaceId: wsId, preset: "workspace_write", agent: "deepseek-harness" });
  await inTurn.promise;
  const env1 = processesOf(fake, agentId)[0]!.spec.env;

  // 开始切换：Argon2 卡住时密钥库是 busy
  const w = await web(sc);
  const entered = holder.hold();
  const switching = w("POST", "/vault/passphrase", { passphrase: PASS, acknowledgeLoss: true });
  await entered;
  expect(await jsonOf(await w("GET", "/vault"))).toMatchObject({ mode: "default", state: "busy" });
  // 切换途中写密钥 409
  expect((await w("PUT", "/secrets/another", { value: "sk-another" })).status).toBe(409);
  // 切换途中：Agent 自己调一次，测试再用它的令牌调几次，都成功
  midSwitch.resolve();
  await midDone.promise;
  const during: number[] = [];
  for (let i = 0; i < 3; i++) during.push(await callProxy(env1));
  // 放开 Argon2：重新加密、提交、改名这一段也一直有请求在调
  let on = true;
  const load = (async () => {
    const out: number[] = [];
    while (on) out.push(await callProxy(env1));
    return out;
  })();
  holder.release();
  const res = await switching;
  on = false;
  const tail = await load;
  expect(res.status).toBe(200);
  expect((await jsonOf(res)).vault).toMatchObject({ mode: "passphrase", state: "unlocked" });
  expect(agentStatuses).toEqual([200, 200]);
  expect(during).toEqual([200, 200, 200]);
  expect(tail.length).toBeGreaterThan(0);
  expect(tail.every((x) => x === 200)).toBe(true);
  await reach(sc, "第一轮跑完", () => sc.get("agents", agentId).status === "completed");
  // 上游收到的都是真密钥，没有令牌
  expect(up.auths.length).toBe(2 + 3 + tail.length);
  expect(up.auths.every((a) => a === `Bearer ${DEEPSEEK_SECRET}`)).toBe(true);
  // 两个密钥都是切换前就有的：列为"还没换"
  const info = await jsonOf(await w("GET", "/vault"));
  expect(info).toMatchObject({ mode: "passphrase", secretCount: 2 });
  expect([...(info.notReplaced as string[])].sort()).toEqual(["deepseek", "openai"]);

  // 重启：锁定，Agent 和代理都没起；旧令牌只在内存里，没了
  sc = await sc.restart({ app: acpApp(fake, vaultApp()) });
  s = sc;
  expect(sc.app.gate()).toBe("locked");
  expect(sc.app.proxyTokens.lookup(env1.DEEPSEEK_API_KEY!)).toBeNull();
  const w2 = await web(sc);
  expect((await w2("POST", `/agents/${agentId}/messages`, { text: "再看一遍", mode: "queue" })).status).toBe(423);
  const ok = await w2("POST", "/vault/unlock", { passphrase: PASS });
  expect(ok.status).toBe(200);
  await sc.app.whenOpen();
  await sc.settle();
  expect(sc.app.vault.reveal("openai")).toBe("sk-s149-openai-1111111111");

  // 解锁后代理照常：你给 Agent 发一条消息，新一代进程用新令牌经代理调上游
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "再看一遍", mode: "queue", from: "user" } });
  await reach(sc, "第二轮跑完", () => sc.find("agentTurns", { agentId }).length === 2 && sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);
  expect(agentStatuses).toEqual([200, 200, 200]);
  expect(up.auths.at(-1)).toBe(`Bearer ${DEEPSEEK_SECRET}`);
  const env2 = processesOf(fake, agentId).at(-1)!.spec.env;
  expect(env2.DEEPSEEK_API_KEY).not.toBe(env1.DEEPSEEK_API_KEY);
  expect(sc.app.proxyTokens.lookup(env2.DEEPSEEK_API_KEY!)).toMatchObject({ agentId, runtimeId: DSH });

  // 改口令要输现在的口令：错的 403，对的才换
  const bad = await w2("PUT", "/vault/passphrase", { current: WRONG, next: PASS2 });
  expect(bad.status).toBe(403);
  expect((await errorOf(bad)).code).toBe("wrong_passphrase");
  const changed = await w2("PUT", "/vault/passphrase", { current: PASS, next: PASS2 });
  expect(changed.status).toBe(200);
  expect(sc.app.store.platformState("vault")).toMatchObject({ mode: "passphrase", reason: "change_passphrase" });
  // 改口令不换主密钥，代理照常
  expect(await callProxy(env2)).toBe(200);
});
