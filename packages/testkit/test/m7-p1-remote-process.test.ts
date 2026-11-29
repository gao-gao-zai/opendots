// SPDX-License-Identifier: GPL-3.0-or-later
// P1（m7-spec 3.2、4.2、4.4、4.6、4.9）端到端：正式的进程管理器经正式的连接管理、假 ssh、真助手在假远端上起真进程；
// core 是 CoreSim（K4 的 machine.link、machine.cleaned 真处理）。看断线后进程记录、Agent 状态照 4.6 变化，重连后照 4.4 收尾。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseRemoteProcessContainer } from "@opendots/contracts";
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

describe.skipIf(process.platform === "win32")("P1：服务器上的进程", () => {
  it("起、输出、正常退出：process.started 带 remote: 容器和 posix 命令行，退出后记录 exited、助手删记录", async () => {
    w = await p1World();
    await w.connect();
    const agentId = w.spawnAgent();
    const child = await w.spawnProcess(agentId, "sh", ["-c", 'read x; echo "got:$x"; exit 3']);
    const rec = w.s.get("processes", child.processId);
    expect(rec).toMatchObject({ status: "running", machineId: w.m, agentId });
    expect(parseRemoteProcessContainer(rec.container)?.machineId).toBe(w.m);
    expect(rec.commandLine).toMatch(/^\/(usr\/)?bin\/sh -c 'read x; echo "got:\$x"; exit 3'$/);
    let out = "";
    child.onStdout((c) => (out += c));
    child.write("hi\n");
    expect(await child.exited).toEqual({ code: 3, signal: null });
    expect(out).toBe("got:hi\n");
    expect(w.s.get("processes", child.processId)).toMatchObject({ status: "exited", exitCode: 3 });
  }, 60_000);

  it("terminate：经助手杀掉、记 stop；服务器上不留进程", async () => {
    w = await p1World();
    await w.connect();
    const agentId = w.spawnAgent();
    const child = await w.spawnProcess(agentId, "sleep", ["30"]);
    await until(() => sleeps(w!) === 1, 10_000, "sleep 起来");
    await w.pm.terminate(child.processId, "stop");
    expect(w.s.get("processes", child.processId)).toMatchObject({ status: "exited", terminateReason: "stop" });
    expect(sleeps(w)).toBe(0);
  }, 60_000);

  it("断线（4.6）→ 重连（4.4）：exited 带 lost；Agent 记失败、会话没加载，进程记录照旧 running；重连后 machine.cleaned、process.exited(machine_lost)", async () => {
    // 不自动重连：断线后的状态先看清楚，再手动连
    w = await p1World({ backoffMs: [600_000] });
    await w.connect();
    const agentId = w.spawnAgent();
    const child = await w.spawnProcess(agentId, "sleep", ["300"]);
    w.boot(agentId, child.processId);
    expect(w.s.get("agents", agentId)).toMatchObject({ status: "running", sessionLoaded: true });
    await until(() => sleeps(w!) === 1, 10_000, "sleep 起来");

    expect(w.remote.killHelper()).toBe(1);
    const exit = await child.exited;
    expect(exit).toEqual({ code: null, signal: null, lost: true });
    // exited 结束时 machine.link offline 已经提交完（驱动、监工的收尾排在 core 处理断线之后）
    const off = w.ofType("machine.link").filter((x) => x.cmd.body.type === "machine.link" && x.cmd.body.payload.state === "offline");
    expect(off).toHaveLength(1);
    expect(off[0]!.outcome.status).toBe("accepted");
    expect((off[0]!.cmd.body.payload as { lostProcessIds: string[] }).lostProcessIds).toEqual([child.processId]);
    expect(w.s.get("agents", agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
    expect(w.s.get("processes", child.processId).status).toBe("running");
    // 库里的 process.exited 不由进程管理器提交（没确认进程树结束）
    expect(w.ofType("process.exited")).toEqual([]);
    expect(w.rpm.has(child.processId)).toBe(false);

    w.reg.connection(w.m).connect({ manual: true });
    await until(() => w!.s.get("processes", child.processId).status === "exited", 30_000, "重连后确认清掉");
    const cleaned = w.ofType("machine.cleaned");
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]!.outcome.status).toBe("accepted");
    expect((cleaned[0]!.cmd.body.payload as { gone: string[] }).gone).toEqual([child.processId]);
    expect(w.s.get("processes", child.processId)).toMatchObject({ status: "exited", terminateReason: "machine_lost" });
    expect(w.s.get("machines", w.m).pendingCleanup).toBeNull();
    expect(w.s.get("agents", agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
    await sleep(50);
    expect(sleeps(w)).toBe(0);
  }, 90_000);
});
