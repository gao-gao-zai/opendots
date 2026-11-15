// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 33（9.4）：清除泄露内容也要清掉内存里的副本（D-134 第 5 点、m1-spec 5.4）。
// Dot 的上下文里有泄露值，你点"清除泄露内容"：正在跑的那次运行被中止，Dot 按改写后的数据库重建，
// 之后发给模型的请求里不再有这个值，没做完的事接着做。
import { request as httpRequest } from "node:http";
import { afterEach, expect, test } from "vitest";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Scenario, allText, fauxAssistantMessage } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const LEAK = "ghp_leakedTOKEN_abcdef123456";
const PLACEHOLDER = "‹secret:leaked›";
/** 和 server 的 PURGE_ABORT_TEXT 一致。 */
const PURGE_ABORT_TEXT = "清除泄露内容，运行被中止";

function call(sc: Scenario, method: string, path: string, opts: { cookie?: string; body?: unknown } = {}): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const port = sc.app.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (method !== "GET") headers.Origin = `http://127.0.0.1:${port}`;
  const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  if (data !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function pair(sc: Scenario): Promise<string> {
  const link = new URL(sc.app.pairing!.issue());
  const res = await call(sc, "GET", link.pathname + link.search);
  expect(res.status).toBe(302);
  return String((res.headers["set-cookie"] as string[])[0]).split(";")[0]!;
}

/** 数据库里所有表的所有行。 */
function dbText(sc: Scenario): string {
  const raw = sc.app.db.raw;
  const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  let out = "";
  for (const t of tables) {
    for (const row of raw.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[]) {
      out += `${t} ${JSON.stringify(row, (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v))}\n`;
    }
  }
  return out;
}

/** 让出事件循环，直到条件成立（只等内存里的状态，最多几百次）。 */
async function yieldUntil(what: string, cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`等不到：${what}`);
}

test("场景 33：Dot 的上下文里有泄露值，清除后下一次模型请求里没有了，在途的运行中止后接着做", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const cookie = await pair(sc);

  // 你把一个值发给了 Dot，Dot 的回复里也带着它：它进了 Dot 的上下文。
  sc.model.say(`记下了：${LEAK}`);
  await sc.tell(`临时用一下这个令牌 ${LEAK}`);
  await sc.settle();
  expect(allText(sc.model.requests.at(-1)!)).toContain(LEAK);

  // 下一条消息的模型请求停在半路；它的回复里还会再带一次这个值。
  let answer!: (m: AssistantMessage) => void;
  sc.model.script(() => new Promise<AssistantMessage>((r) => (answer = r)));
  await sc.tell("帮我看看进度");
  await sc.model.waitRequest(2);
  const before = sc.app.dots.inspect(sc.dotId)!.agent!;
  expect(JSON.stringify(before.state.messages)).toContain(LEAK);

  // 请求在途时清除：Dot 先停下（中止这次运行），在途的回复不会再落库。
  const purge = call(sc, "POST", "/api/v1/maintenance/purge-leak", { cookie, body: { commandId: "cmd:test:purge-ctx", values: [LEAK] } });
  await yieldUntil("Dot 停下", () => sc.app.dots.inspect(sc.dotId)!.agent === null);
  answer(fauxAssistantMessage(`还在用 ${LEAK}`));
  expect((await purge).status).toBe(200);
  await sc.settle();

  // 库里没有了；Dot 内存里的上下文是按改写后的消息重建的。
  expect(dbText(sc)).not.toContain(LEAK);
  const after = sc.app.dots.inspect(sc.dotId)!.agent!;
  expect(after).not.toBe(before);
  expect(JSON.stringify(after.state.messages)).not.toContain(LEAK);
  // 被中止的那一轮记成 aborted；"帮我看看进度"已经送进上下文，重建后不等新投递直接接着做（D-144 第 2 点）。
  expect(sc.find("dotTurns", { dotId: sc.dotId }).some((t) => t.errorKind === "aborted" && t.errorMessage === PURGE_ABORT_TEXT)).toBe(true);
  expect(sc.model.requests).toHaveLength(3);
  const resumed = allText(sc.model.requests[2]!);
  expect(resumed).not.toContain(LEAK);
  expect(resumed).toContain(PLACEHOLDER);
  expect(sc.model.lastInputText()).toContain("帮我看看进度");
  expect(sc.get("dots", sc.dotId).status).toBe("idle");

  // Dot 照常工作，之后的请求里也没有。
  sc.model.say("收到。");
  await sc.tell("还在吗");
  await sc.settle();
  expect(sc.model.requests).toHaveLength(4);
  expect(allText(sc.model.requests[3]!)).not.toContain(LEAK);
  const msgs = sc.app.store.dotMessages(sc.get("dots", sc.dotId).currentSessionId!, -1, 100).filter((m) => !m.excluded);
  expect(JSON.stringify(msgs.at(-1)!.message)).toContain("收到。");
  // 每条投递只送进去一次。
  for (const d of sc.deliveries()) expect(d.status).toBe("delivered");
  expect(sc.events("leak.purged")).toHaveLength(1);
});
