// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的 Codex（m7-spec 3.2、8.4、12.3，A1 块）：驱动按 Linux 建、经助手起；检测经助手、途中断线不算结果；
// 拒绝读取清单经 fs.list 现列；汇报地址是那台机器的转发端口。全用假的进程管理器和假会话，不起 ssh、不连网。
import { remoteRuntimeId, type AgentRuntime, type ManagedChild, type ManagedExit, type ProcessManager, type SpawnSpec } from "@opendots/contracts";
import { ConnectionClosedError, FS_ERROR, RemoteOpError } from "@opendots/remote-helper/protocol";
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { createRemoteAgentAccess, createRemoteCodexDriver, probeRemoteCodex, remoteListDir } from "./codex.ts";
import { isMachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";
import { SAMPLE_HOME as HOME, sampleFacts } from "./test-fixtures.ts";

const MID = "mch_00000000-0000-7000-8000-000000000001";
const INST = "0123456789abcdef0123456789abcdef";

function codexRuntime(o: Partial<AgentRuntime> = {}): AgentRuntime {
  return fx.agentRuntime({
    id: remoteRuntimeId("codex", MID),
    kind: "codex",
    name: "Codex@gpu-1",
    source: "machine",
    launch: null,
    machineId: MID,
    remote: { executable: null, configDir: null, readUserSettings: null },
    ...o,
  });
}

/** 假进程：按命令行回结果。lostOn 里的那一步随连接断了（exited 带 lost）。 */
function fakeProcesses(o: { lostOn?: string; failSpawn?: boolean } = {}) {
  const specs: SpawnSpec[] = [];
  let n = 0;
  const pm: Pick<ProcessManager, "spawn" | "terminate"> & ProcessManager = {
    async spawn(spec) {
      specs.push(spec);
      if (o.failSpawn) throw new Error("起不来");
      const out: ((s: string) => void)[] = [];
      let resolveExit!: (e: ManagedExit) => void;
      const exited = new Promise<ManagedExit>((r) => (resolveExit = r));
      const step = spec.args.join(" ");
      const child: ManagedChild = {
        processId: `prc_${++n}`,
        pid: n,
        write() {},
        closeStdin() {},
        onStdout: (cb) => void out.push(cb),
        onStderr() {},
        exited,
      };
      setTimeout(() => {
        if (o.lostOn === step) return resolveExit({ code: null, signal: null, lost: true });
        if (step === "--version") for (const cb of out) cb("codex-cli 0.169.0\n");
        // app-server 读不到模型列表（直接退出）：版本、登录照样有
        resolveExit({ code: step.startsWith("app-server") ? 1 : 0, signal: null });
      }, 0);
      return child;
    },
    async terminate() {},
  } as ProcessManager;
  return { pm, specs };
}

function session(o: { closed?: boolean; request?: (op: string, params: unknown) => Promise<unknown> } = {}): LocalMuxSession {
  return { isClosed: o.closed ?? false, request: o.request ?? (async () => ({ entries: [], truncated: false })) } as unknown as LocalMuxSession;
}

const machine = (settings = {}) => fx.machine({ id: MID, name: "gpu-1", facts: sampleFacts(), settings });

describe("createRemoteCodexDriver（3.2、12.3）", () => {
  it("开会话：app-server 经助手起在那台机器上，程序、环境按服务器算，带上要继承的变量名", async () => {
    const { pm, specs } = fakeProcesses({ failSpawn: true });
    const d = createRemoteCodexDriver(codexRuntime(), { processes: pm, probeProcesses: pm, machine: () => machine({ inheritEnv: ["CUDA_HOME"] }), instanceId: () => INST });
    await expect(
      d.openSession({
        agentId: "agt_1",
        generation: 1,
        cwd: `${HOME}/proj`,
        model: null,
        reasoningEffort: null,
        preset: "read_only",
        network: false,
        denyRead: [],
        developerInstructions: "",
        mcpServers: [],
        resume: null,
        env: {},
        tmpDir: null,
      } as never),
    ).rejects.toThrow();
    const spec = specs[0]!;
    expect(spec.machine).toMatchObject({ kind: "remote", machineId: MID });
    expect(spec.machine.kind === "remote" && spec.machine.inheritEnv?.names).toContain("CUDA_HOME");
    expect(spec.machine.kind === "remote" && spec.machine.inheritEnv?.names).toContain("HTTPS_PROXY");
    expect(spec.command).toBe("/usr/local/bin/codex");
    expect(spec.env.HOME).toBe(HOME);
    expect(spec.env.NO_PROXY).toBe("127.0.0.1,localhost,::1");
    expect(spec.env.CODEX_HOME).toBeUndefined();
    // 本机的变量一个都不带
    expect(spec.env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
  });

  it("机器还没探测过：MachineUnavailableError（连上、探测完再开）", async () => {
    const { pm } = fakeProcesses();
    const d = createRemoteCodexDriver(codexRuntime(), { processes: pm, probeProcesses: pm, machine: () => fx.machine({ id: MID }), instanceId: () => INST });
    const e = await d.openSession({ agentId: "agt_1", generation: 1, cwd: "/x", preset: "read_only", denyRead: [], mcpServers: [], env: {} } as never).catch((x: unknown) => x);
    expect(isMachineUnavailableError(e)).toBe(true);
  });
});

describe("probeRemoteCodex（3.2、8.1）", () => {
  it("检测进程经助手起在那台机器上，工作目录是 clients/<实例编号>/tmp/，能力按 linux 算", async () => {
    const { pm, specs } = fakeProcesses();
    const r = await probeRemoteCodex(codexRuntime(), { processes: pm, probeProcesses: pm, machine: () => machine(), instanceId: () => INST, session: () => session() });
    expect(r.probe.version).toBe("0.169.0");
    expect(r.probe.loggedIn).toBe(true);
    expect(r.probe.windowsSandbox).toBeNull();
    expect(r.probe.capabilities?.execution?.hostReadOnly).toBe(true);
    expect(specs.map((s) => s.args[0])).toEqual(["--version", "login", "app-server"]);
    for (const s of specs) {
      expect(s.machine).toMatchObject({ kind: "remote", machineId: MID });
      expect(s.cwd).toBe(`${HOME}/.opendots-remote/clients/${INST}/tmp`);
      expect(s.owner).toEqual({ kind: "runtime", id: remoteRuntimeId("codex", MID) });
    }
  });

  it("没连着：MachineUnavailableError，不起进程", async () => {
    const { pm, specs } = fakeProcesses();
    const e = await probeRemoteCodex(codexRuntime(), { processes: pm, probeProcesses: pm, machine: () => machine(), instanceId: () => INST, session: () => null }).catch((x: unknown) => x);
    expect(isMachineUnavailableError(e)).toBe(true);
    expect(specs).toHaveLength(0);
  });

  it("途中断了（进程随连接断了）：MachineUnavailableError，不拿\"没装\"当结果", async () => {
    const { pm } = fakeProcesses({ lostOn: "--version" });
    const e = await probeRemoteCodex(codexRuntime(), { processes: pm, probeProcesses: pm, machine: () => machine(), instanceId: () => INST, session: () => session() }).catch((x: unknown) => x);
    expect(isMachineUnavailableError(e)).toBe(true);
  });
});

describe("remoteListDir、createRemoteAgentAccess（8.4、5.4）", () => {
  it("fs.list：目录不在返回 null；断线是 MachineUnavailableError；别的错误抛出去", async () => {
    expect(await remoteListDir(session({ request: async () => ({ entries: [{ name: "a", type: "file" }], truncated: false }) }), MID, "/x")).toEqual([{ name: "a", type: "file" }]);
    expect(await remoteListDir(session({ request: async () => Promise.reject(new RemoteOpError(FS_ERROR.notFound, "没有")) }), MID, "/x")).toBeNull();
    expect(isMachineUnavailableError(await remoteListDir(session({ request: async () => Promise.reject(new ConnectionClosedError("断了")) }), MID, "/x").catch((x: unknown) => x))).toBe(true);
    expect(isMachineUnavailableError(await remoteListDir(null, MID, "/x").catch((x: unknown) => x))).toBe(true);
    await expect(remoteListDir(session({ request: async () => Promise.reject(new RemoteOpError("failed", "权限")) }), MID, "/x")).rejects.toThrow("权限");
    // 超过上限只列了一部分：抛出去（拒绝读取清单失败时关上）
    await expect(remoteListDir(session({ request: async () => ({ entries: [{ name: "a", type: "dir" }], truncated: true }) }), MID, "/x")).rejects.toThrow("列不全");
  });

  // 拒绝读取清单还要经 fs.realpathBatch 解析符号链接：服务器上什么都解析不了（都当不存在）
  const withRealpath = (request: (op: string, params: unknown) => Promise<unknown>) => async (op: string, params: unknown) =>
    op === "fs.realpathBatch" ? { paths: (params as { paths: string[] }).paths.map(() => null) } : request(op, params);
  const access = (request: (op: string, params: unknown) => Promise<unknown>, o: { port?: number | null } = {}) =>
    createRemoteAgentAccess({
      machine: () => machine({ proxy: { https: "http://proxy:3128" } }),
      runtime: (id) => (id === remoteRuntimeId("claude", MID) ? fx.agentRuntime({ id, kind: "claude", machineId: MID, source: "machine", claude: null, launch: null, remote: { executable: null, configDir: "/data/claude", readUserSettings: true } }) : codexRuntime()),
      instanceId: () => INST,
      session: () => session({ request: withRealpath(request) }),
      forwardPort: () => (o.port === undefined ? 4567 : o.port),
      mcpUrlFor: (_m, p) => `http://127.0.0.1:${p}/mcp`,
    });

  it("拒绝读取：Claude 条目的配置目录、CODEX_HOME 下现列的 sqlite；CODEX_HOME 列不出来（不是断线）整个拒绝", async () => {
    const ok = await access(async (_op, params) => {
      const p = (params as { path: string }).path;
      return { entries: p.endsWith("/.codex") ? [{ name: "state_5.sqlite", type: "file" }] : [], truncated: false };
    }).denyRead(MID, remoteRuntimeId("codex", MID));
    expect(ok).toContain("/data/claude");
    expect(ok).toContain(`${HOME}/.codex/state_5.sqlite`);
    expect(ok).not.toContain(`${HOME}/.codex`);

    const fallback = await access(async (_op, params) => {
      if ((params as { path: string }).path.endsWith("/.codex")) throw new RemoteOpError("failed", "权限不够");
      return { entries: [], truncated: false };
    }).denyRead(MID, remoteRuntimeId("codex", MID));
    expect(fallback).toContain(`${HOME}/.codex`);

    // 列不全（超过 1000 个）：CODEX_HOME 整个拒绝；clients/ 列不全时开不了
    const big = await access(async (_op, params) => ({ entries: [], truncated: (params as { path: string }).path.endsWith("/.codex") })).denyRead(MID, remoteRuntimeId("codex", MID));
    expect(big).toContain(`${HOME}/.codex`);
    await expect(access(async (_op, params) => ({ entries: [], truncated: (params as { path: string }).path.endsWith("/clients") })).denyRead(MID, remoteRuntimeId("codex", MID))).rejects.toThrow("列不全");

    const lost = await access(async () => Promise.reject(new ConnectionClosedError("断了")))
      .denyRead(MID, remoteRuntimeId("codex", MID))
      .catch((x: unknown) => x);
    expect(isMachineUnavailableError(lost)).toBe(true);
  });

  it("环境：联网的给机器设置里的代理；汇报地址是转发端口，没报端口是 MachineUnavailableError", () => {
    const a = access(async () => ({ entries: [], truncated: false }));
    expect(a.agentEnv(MID, true)).toMatchObject({ HTTPS_PROXY: "http://proxy:3128" });
    expect(a.agentEnv(MID, false)).toEqual({});
    // 机器设置里填了代理：命令不从 app-server 的环境里带
    expect(a.agentInheritEnv!(MID, true)).toEqual([]);
    expect(a.mcpUrl(MID)).toBe("http://127.0.0.1:4567/mcp");
    let e: unknown;
    try {
      access(async () => null, { port: null }).mcpUrl(MID);
    } catch (x) {
      e = x;
    }
    expect(isMachineUnavailableError(e)).toBe(true);
  });
});
