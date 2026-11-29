// SPDX-License-Identifier: GPL-3.0-or-later
// S1（m7-spec 15.2）：主要用例端到端走一遍——登记机器、拿指纹、确认、连上、登记项目、派一个服务器上的 Codex Agent
// 跑完交回 Dot、断线后 Agent 停（写锁不放）、重连清理、写锁放开。
//
// 两种"服务器"各跑一遍：
// - 假远端（fake-remote.ts，假 ssh）：完整检查里照常跑（15.1"执行器：Codex 在假远端上跑一轮"）；
// - 本机 sshd（local-sshd.ts，真 ssh 连自己）：只在设了 OPENDOTS_E2E_SSHD=1、有 /usr/sbin/sshd 时跑，否则跳过（完整检查默认不跑）。
//   主机密钥、客户端密钥、sshd_config、ssh_config、known_hosts 全在临时目录里；服务器那头的 home 是临时目录（ForceCommand 换掉），
//   真 home 下不许多出 .opendots-remote。
//
// Codex 是服务器 PATH 里的假脚本（remote-fake-codex.ts），真的 Codex 驱动、真的监工、真的进程管理器经助手跟它对话；
// 不调真 codex、不调模型、不联网。
import { userInfo, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { type CommandBodyInput, type Delivery, type EffectRecord, type EffectType, type ProcessManager, remoteRuntimeId } from "@opendots/contracts";

import { workspaceWriteLockHeld } from "../../core/src/handlers/helpers.ts";
import { AgentSupervisor, SpawnRecorder } from "../../server/src/agents/supervisor.ts";
import { createRemoteAgentAccess, createRemoteCodexDriver } from "../../server/src/remote/codex.ts";
import { createRemoteAgentDirs } from "../../server/src/remote/dirs.ts";
import { MemoryOutputFeed, resolvePaths } from "../../server/src/runtime/basics.ts";
import { RuntimeDriverRegistry } from "../../server/src/runtimes/registry.ts";
import type { ReadStore } from "../../server/src/types.ts";
import { helperBundle, type P1World, p1World, type StartRemote, until } from "./m7-p1-world.ts";
import {
  FAKE_REMOTE_MARKER,
  type FakeRemote,
  remoteFakeCodex,
  type LocalSshd,
  localSshdSkipReason,
  parseFakeCodexRecords,
  realChildProcess,
  realFs,
  type RemoteTestHost,
  startLocalSshd,
} from "../src/index.ts";

interface Host<R extends RemoteTestHost> {
  name: string;
  skip: string | null;
  start?: StartRemote<R>;
  /** 断线：链路没了，服务器上的助手读到 EOF。返回断了几条。 */
  drop(r: R): number;
  /** 用例最后再核对一下这种"服务器"自己的东西。 */
  verify?(r: R): void;
}

const SSHD_SKIP = process.platform === "win32" ? "Windows 上不跑" : localSshdSkipReason();

const FAKE: Host<FakeRemote> = {
  name: "假远端",
  skip: process.platform === "win32" ? "Windows 上不跑" : null,
  // 假 ssh 的会话说没就没的那种断线由 FakeSshSession.disconnect 做；这里杀助手，效果一样（助手没了，ssh 退出）
  drop: (r) => r.killHelper(),
};
const SSHD: Host<LocalSshd> = {
  name: "本机 sshd",
  skip: SSHD_SKIP,
  start: (o) => startLocalSshd({ alias: o.alias, ...(o.env ? { env: o.env } : {}) }),
  // 杀 sshd 的每连接进程：真的 TCP 连接断了，监听的 sshd 留着，还能再连
  drop: (r) => r.killSessions(),
  // 真走了 sshd：密钥认证、只从 127.0.0.1 来（连了不止一次：拿指纹、探测、主连接、重连）
  verify: (r) => {
    expect(r.logs()).toMatch(/Accepted publickey for \S+ from 127\.0\.0\.1/);
    expect(r.logs()).not.toMatch(/Failed password|Invalid user/);
  },
};

const ctx = { attempt: 1, signal: new AbortController().signal } as never;
const dotMessages = (x: P1World<RemoteTestHost>): Delivery[] => x.s.state.find("deliveries", { dotId: x.dotId });

/** 真的监工：驱动是服务器上的 Codex 驱动（createRemoteCodexDriver），sink 是测试台的总线。 */
function supervisorFor(w: P1World<RemoteTestHost>, dataDir: string) {
  const { s } = w;
  const session = (id: string) => w.reg.get(id)?.current ?? null;
  // 进程照 app.ts：远端的 spec 由进程管理器分派给 RemoteProcessManager（每次现取，restart 后换新的）
  const processes: ProcessManager = { spawn: (spec) => w.pm.spawn(spec), terminate: (id, reason) => w.pm.terminate(id, reason) };
  const recorder = new SpawnRecorder(processes);
  const remoteDeps = { processes: recorder, probeProcesses: processes, machine: (id: string) => s.state.get("machines", id), instanceId: () => w.reg.instanceId() };
  const drivers = new RuntimeDriverRegistry({
    codex: createRemoteCodexDriver(s.get("agentRuntimes", remoteRuntimeId("codex", w.m)), remoteDeps),
    runtime: (id) => s.state.get("agentRuntimes", id),
    build: () => {
      throw new Error("这个测试里没有本机的 Agent");
    },
    buildRemote: (rt) => createRemoteCodexDriver(rt, remoteDeps),
  });
  return new AgentSupervisor(
    {
      drivers,
      store: s.state as unknown as ReadStore,
      sink: w.bus,
      clock: { now: () => s.now, nowMs: () => Date.parse(s.now) },
      paths: resolvePaths(dataDir, join(dataDir, "..", `${dataDir.split("/").pop()}.key`)),
      output: new MemoryOutputFeed(),
      activity: { touch() {}, lastActivity: () => null },
      mcp: { url: () => "http://127.0.0.1:1/mcp", issueToken: () => "mcp-tok", revokeAgent() {} },
      processes,
      denyRead: () => [],
      agentEnv: () => ({ LOCAL_ONLY: "1" }),
      remoteDirs: createRemoteAgentDirs({ home: (id) => s.state.get("machines", id)?.facts?.home ?? null, instanceId: () => w.reg.instanceId(), session }),
      remoteAgents: createRemoteAgentAccess({
        machine: (id) => s.state.get("machines", id),
        runtime: (id) => s.state.get("agentRuntimes", id),
        instanceId: () => w.reg.instanceId(),
        session,
        forwardPort: (id) => w.reg.forwardPort(id),
        mcpUrlFor: (_m, port) => `http://127.0.0.1:${port}/mcp`,
      }),
      // 服务器上的项目主工作区不是平台的 worktree，HEAD 这里不取（G1 的 Git 另有用例）
      headCommit: async () => null,
    },
    recorder,
  );
}

function scenario<R extends RemoteTestHost>(h: Host<R>): void {
  describe.skipIf(h.skip !== null)(`S1：${h.name}上的主要用例${h.skip !== null ? `（跳过：${h.skip}）` : ""}`, () => {
    let w: P1World<R> | null = null;
    let dataDir: string | null = null;

    beforeAll(async () => {
      await helperBundle();
    }, 180_000);

    afterEach(async () => {
      await w?.dispose();
      w = null;
      if (dataDir !== null) realFs().rmSync(dataDir, { recursive: true, force: true });
      dataDir = null;
    });

    it("登记、拿指纹、确认、连上；派服务器上的 Codex 跑完交回；断线 Agent 停、写锁不放；重连清理、写锁放开", async () => {
      const fs = realFs();
      // 真 home 下的 .opendots-remote：跑之前有没有、什么时候改的（只看，不碰）
      const realRemoteDir = join(userInfo().homedir, ".opendots-remote");
      const before = fs.existsSync(realRemoteDir) ? fs.statSync(realRemoteDir).mtimeMs : null;

      w = await p1World<R>({ ...(h.start ? { remote: h.start } : {}), backoffMs: [600_000] });
      const x = w;
      const { s, m } = x;
      dataDir = fs.mkdtempSync(join(tmpdir(), "odr-s1-data-"));
      // 服务器 PATH 里的假 codex（连上时探测到，facts.programs.codex 指向它）
      const fake = remoteFakeCodex({ node: process.execPath, controlDir: join(x.remote.home, "codex-ctl"), reply: "README 看完了" });
      const codexPath = x.remote.installBin("codex", fake.script);

      // ---- 连接：登记过的机器拿指纹、确认、连上（connect 走 core 的 machine.probe、confirm_host_key、machine.connect）----
      await x.connect();
      const mach = s.get("machines", m);
      expect(mach.link.state).toBe("ready");
      expect(mach.hostKeys.length).toBeGreaterThan(0);
      if ("hostFingerprint" in x.remote) expect(mach.hostKeys).toEqual([(x.remote as unknown as LocalSshd).hostFingerprint]);
      expect(mach.facts?.home).toBe(x.remote.home);
      expect(mach.facts?.programs.codex?.path).toBe(codexPath);
      // 助手装在服务器那头的临时 home 里
      expect(fs.existsSync(join(x.remote.home, ".opendots-remote", "clients", x.reg.instanceId()!))).toBe(true);

      // ---- 一轮 Codex：工作区可写的 Agent 在服务器上的项目里跑完、交回 Dot ----
      const sup = supervisorFor(x as unknown as P1World<RemoteTestHost>, dataDir);
      const effect = async (type: EffectType, agentId: string): Promise<EffectRecord> => {
        const mine = (e: EffectRecord) => (e.body.payload as { agentId?: string }).agentId === agentId;
        await until(() => s.pending(type, mine).length === 1, 20_000, `${type} 排上`);
        const eff = s.one(type, mine);
        const handler = (sup.handlers() as Record<string, (e: EffectRecord, c: never) => Promise<unknown>>)[type]!;
        const result = await handler(eff, ctx);
        s.succeed(eff, result as never);
        return eff;
      };
      /** 放行服务器上这个线程正在跑的这一轮（假 codex 等这个文件）。 */
      const finishTurn = (agentId: string): void => {
        const thread = s.get("agents", agentId).nativeThreadId!;
        fs.writeFileSync(fake.goFile(thread), "");
      };
      const turnStatus = (agentId: string) => {
        const a = s.get("agents", agentId);
        return a.currentTurnId ? s.get("agentTurns", a.currentTurnId).status : null;
      };

      const agentId = x.spawnAgent("workspace_write");
      await effect("agent.start", agentId);
      let a = s.get("agents", agentId);
      expect(a).toMatchObject({ status: "running", sessionLoaded: true, machineId: m });
      expect(a.nativeThreadId).toMatch(/^thr-fake-\d+$/);
      const running = s.state.find("processes", { agentId, status: "running" });
      expect(running).toHaveLength(1);
      const appServer = running[0]!;
      expect(appServer).toMatchObject({ status: "running", machineId: m, agentId });
      expect(appServer.commandLine.startsWith(`${codexPath} app-server`)).toBe(true);
      await until(() => turnStatus(agentId) === "running", 20_000, "第一轮跑起来");
      expect(workspaceWriteLockHeld(s.state as never, x.remoteWs)).toBe(true);

      // 服务器上的 app-server：起在服务器上的项目目录、HOME 是服务器的 home，CODEX_HOME 在服务器上
      const starts = parseFakeCodexRecords(x.remote.readFile(fake.record)).filter((r) => r.kind === "start");
      expect(starts).toHaveLength(1);
      expect(starts[0]).toMatchObject({ argv: expect.arrayContaining(["app-server"]), cwd: x.repo });
      expect(starts[0]!.env?.HOME).toBe(x.remote.home);
      expect(starts[0]!.env?.CODEX_HOME ?? `${x.remote.home}/.codex`).toMatch(new RegExp(`^${x.remote.home}/`));

      finishTurn(agentId);
      // 没有经汇报工具交汇报（转发不在这个用例里）：core 追问一次（agent.followup_report），这一轮完了交回 Dot
      await effect("agent.followup_report", agentId);
      await until(() => turnStatus(agentId) === "running", 20_000, "追问的一轮跑起来");
      finishTurn(agentId);
      await until(() => s.get("agents", agentId).status === "idle", 20_000, "交回、空闲");
      await sup.idle();
      a = s.get("agents", agentId);
      expect(a).toMatchObject({ status: "idle", sessionLoaded: true });
      const handedBack = dotMessages(x as unknown as P1World<RemoteTestHost>).filter((d) => d.agentId === agentId);
      expect(handedBack.length).toBeGreaterThan(0);
      const methods = parseFakeCodexRecords(x.remote.readFile(fake.record)).flatMap((r) => (r.kind === "request" ? [r.method] : []));
      expect(methods.filter((mm) => mm === "turn/start")).toHaveLength(2);
      expect(methods).toContain("thread/start");

      // ---- 断线就停：再派一轮，跑着的时候链路断了 ----
      s.run("user", { type: "agent.message.send", payload: { agentId, text: "再看一眼 LICENSE", from: "user" } } as CommandBodyInput);
      await effect("agent.send", agentId);
      await until(() => turnStatus(agentId) === "running", 20_000, "第三轮跑起来");
      const errorsBefore = dotMessages(x as unknown as P1World<RemoteTestHost>).filter((d) => d.kind === "agent_error").length;
      expect(h.drop(x.remote)).toBeGreaterThan(0);
      await until(() => s.get("machines", m).link.state === "offline", 20_000, "core 看到断线");
      await until(() => s.get("agents", agentId).status === "failed", 20_000, "Agent 停下");
      expect(s.get("agents", agentId)).toMatchObject({ status: "failed", sessionLoaded: false });
      // 进程记录照旧 running（没确认进程树结束），写锁不放；Dot 收到消息
      expect(s.get("processes", appServer.id).status).toBe("running");
      expect(workspaceWriteLockHeld(s.state as never, x.remoteWs)).toBe(true);
      const errs = dotMessages(x as unknown as P1World<RemoteTestHost>).filter((d) => d.kind === "agent_error");
      expect(errs.length).toBe(errorsBefore + 1);
      expect(errs.at(-1)!.text).toContain("连接断了");
      // 断线就停：服务器上的助手读到 EOF，把 app-server 的进程树杀掉
      await until(() => !fs.existsSync(`/proc/${starts[0]!.pid}`) || /\) Z /.test(fs.readFileSync(`/proc/${starts[0]!.pid}/stat`, "latin1")), 20_000, "服务器上的 app-server 没了");

      // ---- 重连清理：确认进程没了，记 machine_lost，写锁放开 ----
      x.reg.connection(m).connect({ manual: true });
      await until(() => s.get("processes", appServer.id).status === "exited", 30_000, "重连后确认清掉");
      expect(s.get("processes", appServer.id)).toMatchObject({ terminateReason: "machine_lost" });
      expect(x.ofType("machine.cleaned").some((c) => (c.cmd.body.payload as { gone: string[] }).gone.includes(appServer.id))).toBe(true);
      expect(s.get("machines", m).pendingCleanup).toBeNull();
      expect(workspaceWriteLockHeld(s.state as never, x.remoteWs)).toBe(false);
      expect(dotMessages(x as unknown as P1World<RemoteTestHost>).some((d) => d.text.includes("写锁已放开"))).toBe(true);
      expect(s.get("machines", m).link.state).toBe("ready");

      // 服务器那头的 home 是临时目录：真 home 下没有多出 .opendots-remote，也没被改过
      const after = fs.existsSync(realRemoteDir) ? fs.statSync(realRemoteDir).mtimeMs : null;
      expect(after).toBe(before);
      h.verify?.(x.remote);
    }, 180_000);
  });
}

scenario(FAKE);
scenario(SSHD);

describe.skipIf(SSHD_SKIP !== null)(`S1：本机 sshd 测试台自检${SSHD_SKIP !== null ? `（跳过：${SSHD_SKIP}）` : ""}`, () => {
  it("会话从一开始 home 就是临时目录、带着标记；只认临时的客户端密钥，不认密码；dispose 杀干净、删临时目录", async () => {
    const r = await startLocalSshd({ alias: "odr-selfcheck" });
    try {
      const out = r.exec(`printf '%s\\n' "$ODR_SSHD_LOGIN_HOME" "$HOME" "$(pwd)" "$${FAKE_REMOTE_MARKER}" "$(id -un)"`);
      expect(out.status, out.stderr).toBe(0);
      expect(out.stdout.split("\n").slice(0, 5)).toEqual([r.home, r.home, r.home, r.id, r.user]);
      expect(r.home).not.toBe(userInfo().homedir);
      // 只开了公钥认证：要求用密码就连不上
      const pw = r.exec("true");
      expect(pw.status).toBe(0);
      const nopw = realChildProcess().spawnSync(
        r.sshPath,
        ["-o", "BatchMode=yes", "-o", "PreferredAuthentications=password,keyboard-interactive", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "--", r.alias, "true"],
        { env: { PATH: "/usr/bin:/bin", LANG: "C" }, encoding: "utf8", timeout: 30_000 },
      );
      expect(nopw.status).toBe(255);
      // exec 是同步的，sshd 的 stderr 要让出事件循环才收得到
      await until(() => /Accepted publickey for \S+ from 127\.0\.0\.1/.test(r.logs()), 10_000, "sshd 记下公钥登录");
      expect(r.logs()).not.toMatch(/Accepted (password|keyboard-interactive)/);
    } finally {
      await r.dispose();
    }
    expect(r.listening).toBe(false);
    expect(realFs().existsSync(r.home)).toBe(false);
    expect(realFs().existsSync(r.sshPath)).toBe(false);
    expect(r.processes()).toEqual([]);
  }, 60_000);
});
