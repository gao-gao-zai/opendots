// SPDX-License-Identifier: GPL-3.0-or-later
// P1 复核第 1、4 条的端到端（m7-spec 4.4～4.6、4.9、4.10）：正式的进程管理器、连接管理，假 ssh、真助手在假远端上起真进程；
// core 是 CoreSim（K4 的真处理）。看起进程和断线撞在一起、写锁、Dot 收到的消息、重启、正常关闭、放弃后再重连。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Delivery } from "@opendots/contracts";
import { workspaceLockProcesses, workspaceWriteLockHeld } from "../../core/src/handlers/helpers.ts";
import { helperBundle, type P1World, p1World, sleep, until } from "./m7-p1-world.ts";

let w: P1World | null = null;

beforeAll(async () => {
  await helperBundle();
}, 180_000);

afterEach(async () => {
  await w?.dispose();
  w = null;
});

const sleeps = (x: P1World): number => x.remote.processes().filter((p) => p.cmdline[0]?.endsWith("sleep")).length;
const lockHeld = (x: P1World): boolean => workspaceWriteLockHeld(x.s.state as never, x.remoteWs);
const dotMessages = (x: P1World, kind?: string): Delivery[] => x.s.state.find("deliveries", { dotId: x.dotId }).filter((d) => !kind || d.kind === kind);
const linkPayloads = (x: P1World) => x.ofType("machine.link").map((l) => ({ ...(l.cmd.body.payload as { state: string; lostProcessIds: string[]; reason: string | null }), status: l.outcome.status }));

/** 起一个工作区可写的 Agent、跑起来（会话加载着、写锁占着），返回 Agent 和它的进程。 */
async function liveWriter(x: P1World, seconds = 300) {
  const agentId = x.spawnAgent("workspace_write");
  const child = await x.spawnProcess(agentId, "sleep", [String(seconds)]);
  x.boot(agentId, child.processId);
  await until(() => sleeps(x) === 1, 10_000, "sleep 起来");
  return { agentId, child };
}

describe.skipIf(process.platform === "win32")("P1 复核：断线和别的事撞在一起", () => {
  it("proc.spawn 成功后、process.started 落库前断线（这台机器上没有别的 running）：补报 offline，Agent 停下、写锁不放；重连后照 machine_lost 清掉", async () => {
    w = await p1World({ backoffMs: [600_000] });
    await w.connect();
    const agentId = w.spawnAgent("workspace_write");
    const release = w.gate("process.started");
    const p = w.spawnProcess(agentId, "sleep", ["300"]);
    await until(() => w!.holding().includes("process.started"), 10_000, "process.started 停在总线上");
    await until(() => sleeps(w!) === 1, 10_000, "sleep 起来");
    expect(w.remote.killHelper()).toBe(1);
    await until(() => w!.reg.get(w!.m)?.status === "backoff", 10_000, "按断线处理");
    // 断线时库里没有 running 的：offline 被去抖压着，core 还没看到
    expect(linkPayloads(w).filter((l) => l.state === "offline")).toEqual([]);
    release();
    const child = await p;
    expect(await child.exited).toEqual({ code: null, signal: null, lost: true });
    // exited 结束时补报的 offline 已经提交：带上这个进程，core 按 4.6 处理了 Agent
    const off = linkPayloads(w).filter((l) => l.state === "offline");
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({ lostProcessIds: [child.processId], status: "accepted" });
    expect(w.s.get("machines", w.m).link.state).toBe("offline");
    expect(w.s.get("agents", agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
    expect(w.s.get("processes", child.processId).status).toBe("running");
    expect(lockHeld(w)).toBe(true);
    expect(dotMessages(w, "agent_error")).toHaveLength(1);
    expect(dotMessages(w, "agent_error")[0]!.text).toContain("连接断了");

    w.reg.connection(w.m).connect({ manual: true });
    await until(() => w!.s.get("processes", child.processId).status === "exited", 30_000, "重连后确认清掉");
    expect(w.s.get("processes", child.processId)).toMatchObject({ terminateReason: "machine_lost" });
    expect((w.ofType("machine.cleaned")[0]!.cmd.body.payload as { gone: string[] }).gone).toEqual([child.processId]);
    expect(w.s.get("machines", w.m).pendingCleanup).toBeNull();
    expect(lockHeld(w)).toBe(false);
    expect(dotMessages(w).some((d) => d.text.includes("写锁已放开"))).toBe(true);
  }, 90_000);

  it("同样撞在一起、而且 process.started 落库前就自动重连了：ready 等它定下来，先补报 offline 再报 ready，清理结果照样认它", async () => {
    w = await p1World({ backoffMs: [50] });
    await w.connect();
    const agentId = w.spawnAgent("workspace_write");
    const release = w.gate("process.started");
    const p = w.spawnProcess(agentId, "sleep", ["300"]);
    await until(() => w!.holding().includes("process.started"), 10_000, "process.started 停在总线上");
    await until(() => sleeps(w!) === 1, 10_000, "sleep 起来");
    const readies = () => linkPayloads(w!).filter((l) => l.state === "ready").length;
    expect(readies()).toBe(1);
    w.remote.killHelper();
    // 重连做到报 ready 之前，停在等 process.started（settleStarts）
    await until(() => w!.reg.get(w!.m)?.status === "connecting" && w!.remote.helperProcesses().length === 1, 20_000, "重连到握手");
    await sleep(300);
    expect(readies()).toBe(1);
    expect(w.reg.get(w.m)?.status).toBe("connecting");
    release();
    const child = await p;
    expect(await child.exited).toMatchObject({ lost: true });
    await until(() => w!.s.get("processes", child.processId).status === "exited", 30_000, "重连后确认清掉");
    const states = linkPayloads(w).map((l) => `${l.state}:${l.lostProcessIds.join(",")}`);
    const offAt = states.indexOf(`offline:${child.processId}`);
    expect(offAt).toBeGreaterThan(0);
    expect(states.lastIndexOf("ready:")).toBeGreaterThan(offAt);
    expect(w.s.get("processes", child.processId)).toMatchObject({ terminateReason: "machine_lost" });
    expect(w.s.get("agents", agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
    expect(lockHeld(w)).toBe(false);
  }, 90_000);

  it("进程已经退出、process.exited 还在总线上时断线：照常提交、记正常退出；Agent 只失败一次，Dot 只收到一条", async () => {
    w = await p1World({ backoffMs: [600_000] });
    await w.connect();
    const agentId = w.spawnAgent("workspace_write");
    const child = await w.spawnProcess(agentId, "sh", ["-c", "read x; exit 0"]);
    w.boot(agentId, child.processId);
    const release = w.gate("process.exited");
    child.write("go\n");
    await until(() => w!.holding().includes("process.exited"), 10_000, "process.exited 停在总线上");
    w.remote.killHelper();
    await until(() => w!.reg.get(w!.m)?.status === "backoff", 10_000, "按断线处理");
    await w.reg.get(w.m)!.link.idle();
    // 断线时库里还是 running：offline 带上它，core 先按断线停下 Agent
    expect(linkPayloads(w).filter((l) => l.state === "offline")[0]).toMatchObject({ lostProcessIds: [child.processId], status: "accepted" });
    expect(w.s.get("agents", agentId)).toMatchObject({ status: "failed" });
    release();
    expect(await child.exited).toEqual({ code: 0, signal: null });
    const exited = w.ofType("process.exited");
    expect(exited).toHaveLength(1);
    expect(exited[0]!.outcome.status).toBe("accepted");
    expect(w.s.get("processes", child.processId)).toMatchObject({ status: "exited", exitCode: 0 });
    expect(w.s.get("agents", agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
    expect(dotMessages(w, "agent_error")).toHaveLength(1);
    expect(lockHeld(w)).toBe(false);
  }, 90_000);

  it("断线（4.6）：写锁不放、Dot 收到断线的消息；连接断着时 terminate 不报已确认结束", async () => {
    w = await p1World({ backoffMs: [600_000] });
    await w.connect();
    const { agentId, child } = await liveWriter(w);
    expect(lockHeld(w)).toBe(true);
    w.remote.killHelper();
    // 断线后马上 terminate：等 lost 收尾，不提交 process.exited
    await until(() => w!.reg.get(w!.m)?.status === "backoff", 10_000, "按断线处理");
    await w.pm.terminate(child.processId, "stop");
    expect(await child.exited).toMatchObject({ lost: true });
    expect(await w.pm.terminateOwner("agent", agentId, "archive")).toEqual([]);
    expect(w.ofType("process.exited")).toEqual([]);
    expect(w.s.get("processes", child.processId).status).toBe("running");
    expect(w.s.get("agents", agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
    expect(lockHeld(w)).toBe(true);
    const msgs = dotMessages(w, "agent_error");
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.text).toContain("写锁不放");
  }, 90_000);
});

describe.skipIf(process.platform === "win32")("P1 复核：重启、正常关闭、放弃（4.5、4.9、4.10）", () => {
  it("OpenDots 崩溃后重启：启动清理跳过远端记录（本机后端不碰），对账不记成退出、写锁不放；连上后照 restart_cleanup 清掉", async () => {
    w = await p1World({ backoffMs: [600_000] });
    await w.connect();
    const { agentId, child } = await liveWriter(w);
    w.restart();
    // ssh 断了：助手读到 EOF 杀掉整棵树，运行记录留着等下次报回去
    await until(() => sleeps(w!) === 0 && w!.remote.helperProcesses().length === 0, 20_000, "助手收尾退出");
    const running = w.s.state.find("processes", { status: "running" });
    expect(running.map((p) => p.id)).toEqual([child.processId]);
    // 启动第 3 步：远端记录跳过（forbiddenBackend 一碰就抛错，抛了也会被吞成没清掉，这里看返回值和记录）
    expect(await w.pm.cleanupLeftovers(running)).toEqual([]);
    w.s.run("runtime", { type: "runtime.reconcile", payload: { startedAt: w.s.now, cleanedProcessIds: [], firstStart: false } });
    expect(w.s.get("processes", child.processId).status).toBe("running");
    expect(w.s.get("agents", agentId).sessionLoaded).toBe(false);
    expect(lockHeld(w)).toBe(true);

    await w.reg.start();
    await until(() => w!.s.get("processes", child.processId).status === "exited", 30_000, "连上后确认清掉");
    expect(w.s.get("processes", child.processId)).toMatchObject({ terminateReason: "restart_cleanup" });
    expect((w.ofType("machine.cleaned").at(-1)!.cmd.body.payload as { gone: string[] }).gone).toEqual([child.processId]);
    expect(lockHeld(w)).toBe(false);
  }, 120_000);

  it("正常关闭（quiesce 的顺序）：先逐个 terminate 远端进程、确认的先提交，再关连接、报 offline", async () => {
    w = await p1World({ backoffMs: [600_000] });
    await w.connect();
    const a = await liveWriter(w);
    const reader = w.spawnAgent();
    const b = await w.spawnProcess(reader, "sleep", ["301"]);
    await until(() => sleeps(w!) === 2, 10_000, "两个 sleep 起来");
    for (const p of w.s.state.find("processes", { status: "running" })) await w.pm.terminate(p.id, "restart_cleanup");
    await w.reg.shutdown(5_000);
    for (const id of [a.child.processId, b.processId]) expect(w.s.get("processes", id)).toMatchObject({ status: "exited", terminateReason: "restart_cleanup" });
    const order = w.submitted.map((x) => x.cmd.body.type);
    const lastExit = order.lastIndexOf("process.exited");
    const offAt = w.submitted.findIndex((x) => x.cmd.body.type === "machine.link" && (x.cmd.body.payload as { reason: string | null }).reason === "OpenDots 关闭了");
    expect(offAt).toBeGreaterThan(lastExit);
    expect(w.ofType("process.exited").every((x) => x.outcome.status === "accepted")).toBe(true);
    expect(sleeps(w)).toBe(0);
    // 确认结束的进程记录不再占写锁（4.9）；Agent 自己的状态等下次启动对账（restart_cleanup 只改 sessionLoaded）
    expect(workspaceLockProcesses(w.s.state as never, w.remoteWs, null)).toEqual([]);
  }, 90_000);

  it("断开后放弃进程（4.5）：写锁放开；再连上时助手清到的编号本机已不是 running，丢掉，不再提交", async () => {
    w = await p1World({ backoffMs: [600_000] });
    await w.connect();
    const { child } = await liveWriter(w);
    w.remote.killHelper();
    expect(await child.exited).toMatchObject({ lost: true });
    expect(lockHeld(w)).toBe(true);
    w.s.run("user", { type: "machine.abandon_processes", payload: { machineId: w.m, processIds: [child.processId] } });
    expect(w.s.get("processes", child.processId)).toMatchObject({ status: "exited", terminateReason: "machine_lost" });
    expect(lockHeld(w)).toBe(false);
    const before = w.submitted.length;
    w.reg.connection(w.m).connect({ manual: true });
    await until(() => w!.reg.get(w!.m)?.status === "ready" && w!.s.get("machines", w!.m).link.state === "ready", 30_000, "重连");
    await sleep(300);
    const after = w.submitted.slice(before).map((x) => x.cmd.body.type);
    expect(after).not.toContain("machine.cleaned");
    expect(after).not.toContain("process.exited");
    expect(w.s.get("processes", child.processId)).toMatchObject({ status: "exited", terminateReason: "machine_lost" });
    expect(w.s.get("machines", w.m).pendingCleanup).toBeNull();
    expect(sleeps(w)).toBe(0);
  }, 90_000);
});
