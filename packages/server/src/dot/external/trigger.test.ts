// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑经 MCP 下的任务单，trigger 怎么算（m5-spec 2.5、m3-spec 7.6）：决策函数找下单时会话里最近的那一批（core 的 triggerOf），
// 运行时要保证模型做决定时看到的那一批这时已经落库：改动类的 MCP 调用先等对方已经报来的事件处理完（ExternalDotRuntime.mcpCall）。
import { ids, type WorkOrder } from "@opendots/contracts";
import { expect, test } from "vitest";
import { rpcIdHash } from "../../mcp/dot-server.ts";
import { createCodexDot } from "../testing/core-host.ts";
import { EVENTS_WAIT_MS } from "./runtime.ts";
import { endTurn, setup, startTurn, usage, type Env } from "./review-a-harness.ts";

async function chiefWithSpecialist() {
  const env = await setup();
  const spec = createCodexDot(env.host, { name: "专员", role: "specialist" });
  let n = 0;
  const create = (title: string) => {
    const b = env.issued[env.issued.length - 1]!;
    return env.rt.mcpCall(b, "work_order_create", { toDotId: spec, title, description: "照设计稿做", acceptanceCriteria: "能登录" }, ids.dotMcpCommand(b.sessionId, b.generation, 1, rpcIdHash(++n)));
  };
  return { env, create };
}

function orders(env: Env): WorkOrder[] {
  return env.host.store.find("workOrders", { issuerDotId: env.dotId }, { orderBy: "createdAt" });
}

/** 让 dot.message.append 的提交卡住（事件队列处理送达确认时落库慢了），返回放行的办法。 */
function holdAppends(env: Env): () => void {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const real = env.deps.sink;
  env.deps.sink = {
    submit: async (cmd) => {
      if (cmd.body.type === "dot.message.append") await gate;
      return real.submit(cmd);
    },
  };
  return () => {
    env.deps.sink = real;
    release();
  };
}

test("经 MCP 下的单：你的消息那一批之后记 user；只收到平台通知那一批之后记 other，送达确认落库慢了也先等它", async () => {
  const { env, create } = await chiefWithSpecialist();
  env.send("做个登录页");
  await env.settle();
  await startTurn(env);
  const s = env.driver.session;
  const first = await create("登录页");
  expect(first.isError, first.text).toBe(false);
  expect(orders(env)[0]!.trigger).toBe("user");
  s.emit(usage(1000));
  await endTurn(env);

  // 你取消了这张单：总 Dot 收到一条平台通知（不是你的消息），作为新的一轮送进去。
  env.host.run("user", { type: "work_order.cancel", payload: { workOrderId: orders(env)[0]!.id, reason: "先不做" } });
  await env.settle();
  expect(s.last()).toMatchObject({ mode: "turn" });
  expect(s.last().text).toContain("用户取消了你下发给");
  // 对方确认收到了，运行时落库这一批还没做完，模型已经照它调了工具：先等这一批落库，再执行。
  const release = holdAppends(env);
  s.emit({ type: "turn.started" });
  s.confirm();
  const second = create("改做注册页");
  await new Promise((r) => setTimeout(r, 10));
  expect(orders(env)).toHaveLength(1);
  release();
  expect((await second).isError).toBe(false);
  expect(orders(env)[1]!.trigger).toBe("other");
  s.emit(usage(1200));
  await endTurn(env);

  // 反过来：你的消息那一批落库慢了，照样等它，记 user。
  env.send("还是做登录页吧");
  await env.settle();
  const release2 = holdAppends(env);
  s.emit({ type: "turn.started" });
  s.confirm();
  const third = create("登录页（重下）");
  await new Promise((r) => setTimeout(r, 10));
  release2();
  expect((await third).isError).toBe(false);
  expect(orders(env)[2]!.trigger).toBe("user");
  expect(env.timers.delays()).not.toContain(EVENTS_WAIT_MS);
});

test("对方记录里认不出的用户消息（Codex 的 item user，比如旧批的回显）不算你要求的", async () => {
  const { env, create } = await chiefWithSpecialist();
  env.send("做个登录页");
  await env.settle();
  await startTurn(env);
  const s = env.driver.session;
  // 过了一会儿，对方又报了一条和那一批一样的用户消息（运行时原样记下，不带 deliveryIds）：它不是平台送达投递的那一条。
  env.host.clock.advance(1000);
  s.emit({ type: "item", item: { kind: "user", nativeId: "u1", text: s.last().text, tool: null, data: null } });
  await env.settle();
  expect(env.messages().at(-1)).toMatchObject({ role: "user" });
  expect((await create("登录页")).isError).toBe(false);
  expect(orders(env)[0]!.trigger).toBe("other");
});

test("事件队列一直没处理完：最多等 EVENTS_WAIT_MS，照常执行，记一条警告", async () => {
  const { env, create } = await chiefWithSpecialist();
  env.send("做个登录页");
  await env.settle();
  const s = env.driver.session;
  const release = holdAppends(env);
  s.emit({ type: "turn.started" });
  s.confirm();
  const call = create("登录页");
  await new Promise((r) => setTimeout(r, 10));
  expect(orders(env)).toHaveLength(0);
  expect(env.timers.fire((ms) => ms === EVENTS_WAIT_MS)).toBe(1);
  expect((await call).isError).toBe(false);
  expect(orders(env)).toHaveLength(1);
  expect(env.logger.lines.join("\n")).toContain("事件还没处理完");
  release();
  await env.settle();
});
