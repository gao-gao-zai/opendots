// SPDX-License-Identifier: GPL-3.0-or-later
// 机器页的读接口（m7-spec 13.1）：GET /machines 的 MachineView——检测表（按读模型里的事实算）、没确认清掉的进程（4.5 的范围）、
// 删机器的两个前提、实例编号、排着的动作；机器的写路由只认网页会话（D-352）。
import { COMMAND_ROUTES, type Agent, type EffectRecord, type EventBody, type Machine, type MachineFacts, type MachineView, type ManagedProcess, type RemoteLogin } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { machineDetectionTable } from "../remote/install-hints.ts";
import { fx } from "../store/fixtures.ts";
import { API, tokenHarness } from "./m5-d-harness.ts";
import { routeAccess } from "./auth.ts";
import { makeHarness, type Harness } from "./test-helpers.ts";

const AT = "2026-11-29T00:00:00.000Z";
const HEX32 = "0123456789abcdef0123456789abcdef";
const HEX64 = HEX32 + HEX32;
const FP = (c: string) => `SHA256:${c.repeat(43)}`;

function facts(over: Partial<MachineFacts> = {}): MachineFacts {
  return {
    probedAt: AT,
    os: "linux",
    arch: "x64",
    libc: "glibc",
    distro: { id: "ubuntu", idLike: ["debian"], prettyName: "Ubuntu 24.04.3 LTS" },
    uid: 1000,
    home: "/home/me",
    shell: "/bin/bash",
    bootId: HEX32,
    machineIdHash: HEX64,
    programs: {
      node: { path: "/usr/bin/node", version: "24.1.0" },
      npm: { path: "/usr/bin/npm", version: "11.0.0" },
      git: { path: "/usr/bin/git", version: "2.43.0" },
      codex: null,
      claude: null,
      bwrap: null,
    },
    codexHome: null,
    claudeSdk: null,
    systemdUser: false,
    cgroupV2: true,
    isolation: null,
    sandbox: null,
    diskFreeBytes: 1024,
    env: { PATH: "/usr/bin:/bin", HOME: "/home/me", names: ["PATH", "HOME", "HTTPS_PROXY"] },
    proxy: { https: "*.example.com", http: null, all: null, noProxySet: false },
    ...over,
  };
}

function machine(over: Partial<Machine> = {}): Machine {
  return {
    id: "mch_1",
    name: "gpu1",
    sshAlias: "gpu1",
    port: null,
    singleUserAck: true,
    enabled: true,
    hostKeys: [FP("A")],
    pendingHostKeys: null,
    link: { state: "ready", reason: null, since: AT },
    lastReadyAt: AT,
    facts: facts(),
    identity: { machineIdHash: HEX64, uid: 1000 },
    pendingIdentity: null,
    pendingCleanup: null,
    settings: { paths: {}, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 },
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

function proc(id: string, over: Partial<ManagedProcess> = {}): ManagedProcess {
  return {
    id,
    ownerKind: "agent",
    ownerId: "ag_1",
    agentId: "ag_1",
    generation: 1,
    pid: 10,
    startedAtOs: AT,
    commandLine: "codex app-server",
    container: `remote:mch_1:${HEX32}:x`,
    status: "running",
    terminateReason: null,
    exitCode: null,
    updatedAt: AT,
    machineId: "mch_1",
    ...over,
  };
}

function effect(id: string, body: EffectRecord["body"], status: EffectRecord["status"] = "pending"): EffectRecord {
  return { effectId: id, commandId: `c_${id}`, queueKey: "machine:mch_1", body, status, attemptCount: 0, stopRequested: false, availableAt: AT, lastError: null, createdAt: AT, updatedAt: AT, completedAt: null };
}

async function get<T>(h: Harness, path: string): Promise<T> {
  const res = await h.request("GET", `/api/v1${path}`);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
}

function seed(h: Harness, m: Machine): void {
  const ev = (type: string, payload: unknown) => h.store.append({ type, payload } as EventBody);
  ev("machine.updated", m);
  ev("remote.instance_created", { instanceId: HEX32 });
  ev("agent.updated", { id: "ag_1", title: "改登录页", status: "failed", executionKind: "workspace", workspaceId: "ws_1", machineId: "mch_1", sessionLoaded: false, createdAt: AT, updatedAt: AT } as unknown as Agent);
}

describe("GET /machines（13.1）", () => {
  it("外部令牌不能从机器清理名单找回受管执行的标题或进程", async () => {
    const h = await tokenHarness();
    seed(h, machine({ pendingCleanup: { stuck: ["prc_secret"], unknown: [], unmentioned: [] } }));
    h.store.append({ type: "work_order.updated", payload: fx.workOrder({ id: "wo_secret", managed: {
      goalId: "g", goalTitle: "私有目标", revision: 1, scope: { kind: "host", machineId: "mch_1" },
      criteria: [], history: [], dependsOn: [], paused: false,
    } }) });
    h.store.append({ type: "agent.updated", payload: fx.agent({ id: "ag_1", title: "私有标题", workOrderId: "wo_secret", machineId: "mch_1" }) });
    h.store.append({ type: "process.updated", payload: proc("prc_secret") });
    expect((await get<MachineView>(h, "/machines/mch_1")).unconfirmed[0]?.agentTitle).toBe("私有标题");
    const { token } = await h.activeToken("admin");
    for (const path of ["/machines", "/machines/mch_1"]) {
      const response = await h.bearer("GET", API + path, token);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toMatch(/prc_secret|私有标题|ag_1/);
    }
  });
  it("连着时：没确认清掉的只算 pendingCleanup 里还 running 的，按 stuck→unknown→unmentioned 只认第一处；正常在跑的不算", async () => {
    const h = await makeHarness();
    seed(h, machine({ pendingCleanup: { stuck: ["prc_1"], unknown: ["prc_1", "prc_2"], unmentioned: ["prc_gone"] } }));
    for (const id of ["prc_1", "prc_2", "prc_3"]) h.store.append({ type: "process.updated", payload: proc(id) } as EventBody);
    const { items } = await get<{ items: MachineView[] }>(h, "/machines");
    expect(items).toHaveLength(1);
    const v = items[0]!;
    expect(v.unconfirmed.map((p) => [p.id, p.category])).toEqual([
      ["prc_1", "stuck"],
      ["prc_2", "unknown"],
    ]);
    expect(v.unconfirmed[0]!.agentTitle).toBe("改登录页");
    expect(v.runningProcesses).toBe(3);
    expect(v.instanceId).toBe(HEX32);
    expect(v.checks?.map((r) => r.item)).toEqual(["os", "node", "git", "codex", "codex_login", "claude", "claude_login", "claude_sdk", "bwrap", "sandbox", "isolation", "proxy"]);
  });

  it("连不上时：这台机器上所有还 running 的都算（lost）；别的机器、本机、已退出的不算", async () => {
    const h = await makeHarness();
    seed(h, machine({ link: { state: "offline", reason: "连接断了", since: AT } }));
    h.store.append({ type: "process.updated", payload: proc("prc_1") } as EventBody);
    h.store.append({ type: "process.updated", payload: proc("prc_2", { status: "exited" }) } as EventBody);
    h.store.append({ type: "process.updated", payload: proc("prc_3", { machineId: null, container: "/sys/fs/cgroup/x" }) } as EventBody);
    const v = await get<MachineView>(h, "/machines/mch_1");
    expect(v.unconfirmed.map((p) => [p.id, p.category])).toEqual([["prc_1", "lost"]]);
    expect(v.runningProcesses).toBe(1);
  });

  it("删机器的前提：还没停下的 Agent（含会话还加载着的）；排着的动作写进 activity", async () => {
    const h = await makeHarness();
    seed(h, machine());
    h.store.append({ type: "agent.updated", payload: { id: "ag_2", title: "x", status: "idle", executionKind: "workspace", workspaceId: "ws_1", machineId: "mch_1", sessionLoaded: true, createdAt: AT, updatedAt: AT } } as EventBody);
    h.store.append({ type: "agent.updated", payload: { id: "ag_3", title: "y", status: "running", executionKind: "workspace", workspaceId: "ws_1", machineId: "mch_1", sessionLoaded: true, createdAt: AT, updatedAt: AT } } as EventBody);
    h.store.effectRows.set("e1", effect("e1", { type: "machine.install_sdk", payload: { machineId: "mch_1" } }, "running"));
    h.store.effectRows.set("e2", effect("e2", { type: "machine.probe", payload: { machineId: "mch_1", what: "facts" } }));
    h.store.effectRows.set("e3", effect("e3", { type: "machine.connect", payload: { machineId: "mch_1", action: "connect" } }, "succeeded"));
    const v = await get<MachineView>(h, "/machines/mch_1");
    expect(v.liveAgents).toBe(2);
    expect(v.activity).toEqual({ probe: "facts", connect: null, installSdk: "running" });
  });

  it("没有这台机器 404；还没探测过的检测表为 null", async () => {
    const h = await makeHarness();
    expect((await h.request("GET", "/api/v1/machines/mch_x")).status).toBe(404);
    seed(h, machine({ facts: null, link: { state: "unknown", reason: null, since: AT } }));
    expect((await get<MachineView>(h, "/machines/mch_1")).checks).toBeNull();
  });

  it("写路由只认网页会话（D-352），读路由是只读档", () => {
    const routes = COMMAND_ROUTES.filter((r) => r.command.startsWith("machine."));
    expect(routes.map((r) => r.command).sort()).toEqual(
      [
        "machine.abandon_processes",
        "machine.confirm_host_key",
        "machine.confirm_identity",
        "machine.connect",
        "machine.create",
        "machine.delete",
        "machine.disconnect",
        "machine.install_claude_sdk",
        "machine.refresh",
        "machine.update",
      ].sort(),
    );
    for (const r of routes) {
      expect(r.tokenScope, r.command).toBe("web");
      expect(routeAccess(r.method, `/api/v1${r.path.replace(":id", "mch_1")}`), r.command).toBe("web");
    }
    expect(routeAccess("GET", "/api/v1/machines")).toBe("read");
  });

  it("网页发起 clone 的 POST /machines/:id/clone 是 project.clone，只认网页会话（D-354）", () => {
    const r = COMMAND_ROUTES.find((x) => x.command === "project.clone");
    expect(r).toMatchObject({ method: "POST", path: "/machines/:id/clone", params: { id: "machineId" }, tokenScope: "web" });
    expect(routeAccess("POST", "/api/v1/machines/mch_1/clone")).toBe("web");
  });
});

describe("检测表（2.3，按读模型里的事实）", () => {
  const row = (m: Machine, item: string) => machineDetectionTable(m)!.find((r) => r.item === item)!;

  it("Node 22 以上才能连；没有、版本低的是 blocking，填了路径却没找到时写明", () => {
    expect(row(machine(), "node")).toMatchObject({ status: "ok", blocking: false });
    const old = facts({ programs: { ...facts().programs, node: { path: "/usr/bin/node", version: "18.19.1" } } });
    expect(row(machine({ facts: old }), "node")).toMatchObject({ status: "outdated", blocking: true });
    const none = facts({ programs: { ...facts().programs, node: null } });
    expect(row(machine({ facts: none }), "node").detail).toBe("服务器上没有 Node 22 以上");
    const set = machine({ facts: none, settings: { ...machine().settings, paths: { node: "/opt/node/bin/node" } } });
    expect(row(set, "node").detail).toContain("/opt/node/bin/node");
    expect(row(set, "node").hint?.docUrl).toContain("nodejs.org");
  });

  it("系统不是 Linux x64、arm64 的不支持；git 低于 2.38 给升级说明", () => {
    expect(row(machine({ facts: facts({ os: "freebsd" }) }), "os")).toMatchObject({ status: "unsupported", blocking: true });
    const g = facts({ programs: { ...facts().programs, git: { path: "/usr/bin/git", version: "2.34.1" } } });
    expect(row(machine({ facts: g }), "git").status).toBe("outdated");
    expect(row(machine(), "git").status).toBe("ok");
  });

  it("没找到的给命令（核对过的才有命令）；bubblewrap 没有只是提醒", () => {
    const codex = row(machine(), "codex");
    expect(codex.status).toBe("missing");
    expect(codex.hint?.command).toBe("npm install -g @openai/codex");
    expect(row(machine(), "bwrap")).toMatchObject({ status: "warn", hint: { command: "sudo apt-get install -y bubblewrap" } });
    expect(row(machine(), "claude").hint?.command).toBeNull();
  });

  it("codex、claude 的登录状态两行（2.3、13.1）：已登录 ok、没登录 warn、未知 unknown；旧的事实里没有时写重新检测", () => {
    expect(row(machine(), "codex_login")).toMatchObject({ status: "unknown", detail: expect.stringContaining("重新检测"), hint: null, blocking: false });
    expect(row(machine(), "claude_login").status).toBe("unknown");
    const withLogins = (codex: RemoteLogin) =>
      machine({ facts: facts({ logins: { codex, claude: { state: "unknown", detail: "claude 没有可靠的只读登录检查命令，登录状态未知" } } }) });
    expect(row(withLogins({ state: "logged_in", detail: "已登录（ChatGPT）" }), "codex_login")).toMatchObject({ status: "ok", detail: "已登录（ChatGPT）" });
    expect(row(withLogins({ state: "not_logged_in", detail: "没登录" }), "codex_login")).toMatchObject({ status: "warn", blocking: false });
    expect(row(withLogins({ state: "unknown", detail: "超时" }), "codex_login").status).toBe("unknown");
    expect(row(withLogins({ state: "logged_in", detail: "x" }), "claude_login")).toMatchObject({ status: "unknown", detail: expect.stringContaining("登录状态未知") });
  });

  it("claude 可以不装（EDGE-5）：用 SDK 自带的时不报红；填了路径却没找到的照样算缺", () => {
    const sdk = { version: "0.3.326", dir: "/home/me/.opendots-remote/claude-sdk/0.3.326" };
    // 只装了 SDK：满足
    expect(row(machine({ facts: facts({ claudeSdk: sdk }) }), "claude")).toMatchObject({ status: "ok", detail: "没装，用 Claude Agent SDK 自带的", hint: null, blocking: false });
    // SDK 也没装（或者不是测过的版本）：只提醒，不是红点
    expect(row(machine(), "claude")).toMatchObject({ status: "warn", blocking: false });
    expect(row(machine(), "claude").detail).toContain("可以不装");
    expect(row(machine({ facts: facts({ claudeSdk: { version: "0.3.1", dir: "/x" } }) }), "claude").status).toBe("warn");
    // 机器设置里填了 claude 的路径却找不到：会照填的起，起不来，照样是缺
    const set = machine({ facts: facts({ claudeSdk: sdk }), settings: { ...machine().settings, paths: { claude: "/opt/claude/bin/claude" } } });
    expect(row(set, "claude")).toMatchObject({ status: "missing" });
    expect(row(set, "claude").detail).toContain("/opt/claude/bin/claude");
    // 装了、版本够：照旧
    const has = facts({ claudeSdk: sdk, programs: { ...facts().programs, claude: { path: "/home/me/.local/bin/claude", version: "2.1.326" } } });
    expect(row(machine({ facts: has }), "claude").status).toBe("ok");
  });

  it("SDK、沙箱、进程隔离、代理", () => {
    expect(row(machine(), "claude_sdk").status).toBe("missing");
    expect(row(machine({ facts: facts({ claudeSdk: { version: "0.3.326", dir: "/home/me/.opendots-remote/claude-sdk/0.3.326" } }) }), "claude_sdk").status).toBe("ok");
    expect(row(machine({ facts: facts({ claudeSdk: { version: "0.3.1", dir: "/x" } }) }), "claude_sdk").status).toBe("outdated");
    expect(row(machine(), "sandbox").status).toBe("unknown");
    expect(row(machine({ facts: facts({ sandbox: { state: "unavailable", reason: "没有 bwrap" } }) }), "sandbox")).toMatchObject({ status: "warn" });
    expect(row(machine({ facts: facts({ isolation: "pgroup" }) }), "isolation").status).toBe("warn");
    expect(row(machine({ facts: facts({ isolation: "systemd_user_scope" }) }), "isolation").status).toBe("ok");
    expect(row(machine(), "proxy").detail).toBe("用服务器的 HTTPS_PROXY（*.example.com，值不回本机）");
    expect(row(machine({ settings: { ...machine().settings, proxy: { https: "http://10.0.0.1:3128" } } }), "proxy").detail).toBe("用机器设置里的代理");
    expect(row(machine({ facts: facts({ proxy: { https: null, http: null, all: null, noProxySet: false } }) }), "proxy").detail).toBe("服务器环境里没有代理变量");
  });
});
