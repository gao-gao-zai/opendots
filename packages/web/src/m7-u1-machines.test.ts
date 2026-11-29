// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 U1 块（m7-spec 13.1）：设置 → 机器。状态的叫法、登记表单的核对（机器名撞条目名当场提示）、机器设置的表单、
// 按钮能不能点、放弃进程的确认文字（4.5）、删机器后要手动删的目录（第 20 节第 9 题）、命令的路径、事件来了重拉、渲染。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { DEFAULT_SETTINGS, isClientForbiddenSettingPath } from "@opendots/contracts";
import type { EventBody, MachineFacts, MachineView } from "@opendots/contracts";
import { planCacheOps } from "./api/cacheUpdates.ts";
import { commands } from "./api/commands.ts";
import { qk } from "./api/keys.ts";
import { machinesBusy } from "./api/machines.ts";
import { hrefFor, parseHash } from "./lib/router.ts";
import {
  HOST_KEY_CHECK_COMMAND,
  addFormIssues,
  connectBlocker,
  deleteBlocker,
  disconnectBlocker,
  installSdkBlocker,
  linkText,
  machineNameIssue,
  machinesText,
  refreshBlocker,
  remoteCleanup,
  settingsFormOf,
  settingsIssues,
  sshProgramProblem,
  unconfirmedBadge,
  unconfirmedSummary,
  updateBodyOf,
} from "./pages/settings/machines.ts";
import { MachinesSettings } from "./pages/settings/MachinesSettings.tsx";
import { stored } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

const AT = "2026-11-29T00:00:00.000Z";
const HEX32 = "0123456789abcdef0123456789abcdef";
const HEX64 = HEX32 + HEX32;
const FP = (c: string) => `SHA256:${c.repeat(43)}`;

const FACTS: MachineFacts = {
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
  programs: { node: { path: "/usr/bin/node", version: "24.1.0" }, npm: null, git: null, codex: null, claude: null, bwrap: null },
  codexHome: null,
  claudeSdk: null,
  systemdUser: true,
  cgroupV2: true,
  isolation: null,
  sandbox: null,
  diskFreeBytes: null,
  env: { names: [] },
  proxy: { https: null, http: null, all: null, noProxySet: false },
};

function mv(over: Partial<MachineView> = {}): MachineView {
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
    facts: FACTS,
    identity: { machineIdHash: HEX64, uid: 1000 },
    pendingIdentity: null,
    pendingCleanup: null,
    settings: { paths: {}, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 },
    createdAt: AT,
    updatedAt: AT,
    checks: null,
    unconfirmed: [],
    runningProcesses: 0,
    liveAgents: 0,
    instanceId: HEX32,
    activity: { probe: null, connect: null, installSdk: null },
    ...over,
  };
}

describe("状态的叫法（13.1 的列表）", () => {
  it("已连接、连接中、连不上带原因、主机指纹变了、身份变了、认证失败、不支持、停用", () => {
    expect(linkText(mv())).toBe("已连接");
    expect(linkText(mv({ link: { state: "connecting", reason: null, since: AT } }))).toBe("连接中");
    expect(linkText(mv({ link: { state: "offline", reason: "连接超时", since: AT } }))).toBe("连不上（连接超时）");
    expect(linkText(mv({ link: { state: "host_key_changed", reason: null, since: AT } }))).toBe("主机指纹变了");
    expect(linkText(mv({ link: { state: "identity_changed", reason: null, since: AT } }))).toBe("身份变了");
    expect(linkText(mv({ link: { state: "auth_failed", reason: null, since: AT } }))).toBe("认证失败");
    expect(linkText(mv({ link: { state: "unsupported", reason: "不是 Linux", since: AT } }))).toBe("不支持（不是 Linux）");
    expect(linkText(mv({ enabled: false }))).toBe("已停用");
  });
});

describe("登记表单（2.1）", () => {
  it("机器名：格式、重名、会让 Codex@名字、Claude@名字和已有条目撞上", () => {
    expect(machineNameIssue("", [], [])).toBe("要填名字");
    expect(machineNameIssue("GPU1", [], [])).toContain("小写字母");
    expect(machineNameIssue("a".repeat(33), [], [])).toContain("1～32");
    expect(machineNameIssue("gpu1", [{ name: "gpu1" }], [])).toContain("已经有叫「gpu1」的服务器了");
    expect(machineNameIssue("gpu2", [], [{ name: "Claude@gpu2" }])).toContain("Claude@gpu2");
    expect(machineNameIssue("gpu2", [{ name: "gpu1" }], [{ name: "Codex" }])).toBeNull();
  });

  it("ssh 别名照 contracts 校验；端口 1～65535；不勾只有我一个人用不能添加", () => {
    const issues = addFormIssues({ name: "gpu1", sshAlias: "-oProxyCommand=x", port: "70000", singleUserAck: false }, [], []);
    expect(issues.sshAlias).toContain("不能以 - 开头");
    expect(issues.port).toContain("1～65535");
    expect(issues.singleUserAck).toBe("不勾不能添加");
    expect(addFormIssues({ name: "gpu1", sshAlias: "me@10.0.0.5", port: "", singleUserAck: true }, [], [])).toEqual({ name: null, sshAlias: null, port: null, singleUserAck: null });
    expect(addFormIssues({ name: "gpu1", sshAlias: "a%h", port: "", singleUserAck: true }, [], []).sshAlias).toContain("%");
  });
});

describe("机器设置（9.1、9.2、8.2、11.2）", () => {
  it("路径要是规范的 posix 绝对路径，代理不能带用户名密码，环境变量名合格，并发 1～16", () => {
    const f = settingsFormOf(mv());
    expect(settingsIssues(f)).toEqual([]);
    const bad = { ...f, paths: { ...f.paths, node: "relative/node" }, proxy: { ...f.proxy, https: "http://u:p@proxy:3128" }, inheritEnv: "GOOD\n1BAD", maxConcurrentHostAgents: 0 };
    const fields = settingsIssues(bad).map((i) => i.field);
    expect(fields).toEqual(["paths.node", "proxy.https", "inheritEnv", "maxConcurrentHostAgents"]);
    expect(settingsIssues(bad).find((i) => i.field === "proxy.https")?.message).toContain("在服务器的环境里配");
  });

  it("会换掉配置目录的变量（CODEX_HOME、CLAUDE_CONFIG_DIR、XDG_CONFIG_HOME）不能继承", () => {
    const f = settingsFormOf(mv());
    const issues = settingsIssues({ ...f, inheritEnv: "OPENAI_API_KEY\nCODEX_HOME\nCLAUDE_CONFIG_DIR\nXDG_CONFIG_HOME" });
    expect(issues.map((i) => i.field)).toEqual(["inheritEnv"]);
    expect(issues[0]?.message).toContain("CODEX_HOME、CLAUDE_CONFIG_DIR、XDG_CONFIG_HOME 不能继承");
    expect(settingsIssues({ ...f, inheritEnv: "OPENAI_API_KEY\ncodex_home" })).toEqual([]);
  });

  it("只带改了的；settings 里给的那几组整组替换；空的不写", () => {
    const m = mv({ settings: { paths: { node: "/opt/node" }, proxy: {}, inheritEnv: ["A"], maxConcurrentHostAgents: 1 } });
    const f = settingsFormOf(m);
    expect(updateBodyOf(m, f)).toEqual({});
    const next = { ...f, port: "2222", paths: { ...f.paths, node: "", git: " /usr/local/bin/git " }, inheritEnv: "A, B\nB", maxConcurrentHostAgents: 3 };
    expect(updateBodyOf(m, next)).toEqual({ port: 2222, settings: { paths: { git: "/usr/local/bin/git" }, inheritEnv: ["A", "B"], maxConcurrentHostAgents: 3 } });
    expect(updateBodyOf(m, { ...f, enabled: false })).toEqual({ enabled: false });
  });
});

describe("按钮能不能点", () => {
  it("连接：停用、指纹或身份等确认、已连着、正在连都不能点，写原因", () => {
    expect(connectBlocker(mv())).toBe("已经连着");
    expect(connectBlocker(mv({ link: { state: "offline", reason: null, since: AT } }))).toBeNull();
    expect(connectBlocker(mv({ enabled: false, link: { state: "offline", reason: null, since: AT } }))).toContain("已停用");
    expect(connectBlocker(mv({ hostKeys: [], pendingHostKeys: [FP("B")], link: { state: "unknown", reason: null, since: AT } }))).toBe("先核对主机指纹");
    expect(connectBlocker(mv({ pendingHostKeys: [FP("B")], link: { state: "host_key_changed", reason: null, since: AT } }))).toContain("指纹变了");
    expect(connectBlocker(mv({ link: { state: "identity_changed", reason: null, since: AT } }))).toContain("身份变了");
    expect(disconnectBlocker(mv())).toBeNull();
    expect(disconnectBlocker(mv({ link: { state: "auth_failed", reason: null, since: AT } }))).toBe("没有连着");
  });

  it("装 SDK、重新检测要连着；装着的不重复点", () => {
    expect(installSdkBlocker(mv())).toBeNull();
    expect(installSdkBlocker(mv({ link: { state: "offline", reason: null, since: AT } }))).toBe("连上后才能装");
    expect(installSdkBlocker(mv({ activity: { probe: null, connect: null, installSdk: "running" } }))).toBe(machinesText.installSdkRunning);
    expect(refreshBlocker(mv({ link: { state: "offline", reason: null, since: AT } }))).toBe("先连接");
    expect(machinesBusy([mv()])).toBe(false);
    expect(machinesBusy([mv({ activity: { probe: "host_key", connect: null, installSdk: null } })])).toBe(true);
  });

  it("删除：有进程没确认清掉、有 Agent 没停下时不能点，写原因", () => {
    expect(deleteBlocker(mv())).toBeNull();
    expect(deleteBlocker(mv({ runningProcesses: 2 }))).toContain("还有 2 个进程没确认清掉");
    expect(deleteBlocker(mv({ liveAgents: 1 }))).toContain("还有 1 个 Agent 没停下");
  });
});

describe("放弃进程（4.5）和删机器以后（第 20 节第 9 题）", () => {
  const p = (id: string, category: "lost" | "stuck" | "unknown" | "unmentioned") => ({ id, category, ownerKind: "agent", agentId: null, agentTitle: null, updatedAt: AT });

  it("写明数量和类别", () => {
    expect(unconfirmedSummary([p("a", "lost"), p("b", "lost"), p("c", "stuck")])).toBe("3 个：2 个断线时在跑的或 OpenDots 重启前留下的、1 个杀不掉的");
    expect(unconfirmedBadge(mv({ unconfirmed: [p("a", "unknown")] }))).toBe("有 1 个进程没确认清掉");
    expect(unconfirmedBadge(mv())).toBeNull();
  });

  it("服务器上要手动删的目录和命令；实例编号不合格不给命令", () => {
    expect(remoteCleanup(HEX32, "/home/me")).toEqual({
      dir: `/home/me/.opendots-remote/clients/${HEX32}/`,
      command: `rm -rf ~/.opendots-remote/clients/${HEX32}`,
      root: "/home/me/.opendots-remote",
    });
    expect(remoteCleanup("../x", null)).toEqual({ dir: "~/.opendots-remote/clients/", command: null, root: "~/.opendots-remote" });
  });
});

describe("命令的路径、事件、地址", () => {
  it("每条命令走 /machines 下的路由，路径参数不进请求体", () => {
    expect(commands.machineCreate({ name: "gpu1", sshAlias: "gpu1", singleUserAck: true })).toEqual({ method: "POST", path: "/machines", body: { name: "gpu1", sshAlias: "gpu1", singleUserAck: true } });
    expect(commands.machineUpdate("m/1", { enabled: false })).toEqual({ method: "PATCH", path: "/machines/m%2F1", body: { enabled: false } });
    expect(commands.machineDelete("mch_1")).toEqual({ method: "DELETE", path: "/machines/mch_1" });
    expect(commands.machineConfirmHostKey("mch_1", [FP("A")])).toEqual({ method: "POST", path: "/machines/mch_1/confirm-host-key", body: { fingerprints: [FP("A")] } });
    expect(commands.machineConfirmIdentity("mch_1", { machineIdHash: HEX64, uid: 0 }).path).toBe("/machines/mch_1/confirm-identity");
    expect(commands.machineAbandonProcesses("mch_1", ["prc_1"])).toEqual({ method: "POST", path: "/machines/mch_1/abandon-processes", body: { processIds: ["prc_1"] } });
    for (const [spec, tail] of [
      [commands.machineConnect("mch_1"), "connect"],
      [commands.machineDisconnect("mch_1"), "disconnect"],
      [commands.machineInstallClaudeSdk("mch_1"), "install-claude-sdk"],
      [commands.machineRefresh("mch_1"), "refresh"],
    ] as const) {
      expect(spec).toEqual({ method: "POST", path: `/machines/mch_1/${tail}`, body: {} });
    }
  });

  it("机器的事件、服务器上的进程、机器的动作结束：机器页重拉；本机的进程、别的动作不管", () => {
    const inv = [{ op: "invalidate", key: qk.machines() }];
    expect(planCacheOps(stored({ type: "machine.updated", payload: mv() } as EventBody))).toEqual(inv);
    expect(planCacheOps(stored({ type: "machine.deleted", payload: { id: "mch_1" } } as EventBody))).toEqual(inv);
    expect(planCacheOps(stored({ type: "remote.instance_created", payload: { instanceId: HEX32 } } as EventBody))).toEqual(inv);
    expect(planCacheOps(stored({ type: "process.updated", payload: { id: "p", machineId: "mch_1" } } as unknown as EventBody))).toEqual(inv);
    expect(planCacheOps(stored({ type: "process.updated", payload: { id: "p", machineId: null } } as unknown as EventBody))).toEqual([]);
    const settled = (effectType: string) => stored({ type: "effect.settled", payload: { effectId: "e", effectType, outcome: "succeeded", note: null } } as EventBody);
    expect(planCacheOps(settled("machine.install_sdk"))).toEqual(inv);
    expect(planCacheOps(settled("checkpoint.commit"))).toEqual([]);
  });

  it("#/settings/machines/<编号> 打开机器页", () => {
    expect(parseHash("#/settings/machines/mch_1")).toEqual({ page: "settings", section: "machines", itemId: "mch_1" });
    expect(hrefFor({ page: "settings", section: "machines", itemId: "mch_1" })).toBe("#/settings/machines/mch_1");
  });
});

describe("渲染（13.1）", () => {
  const render = (items: MachineView[], itemId: string | null = null) =>
    ssr((qc) => {
      qc.setQueryData(qk.machines(), { items, nextCursor: null });
      qc.setQueryData(qk.runtimes(), { items: [], nextCursor: null });
    })(createElement(MachinesSettings, { itemId }));

  it("没有机器时是添加表单：只有我一个人用的勾选和原因，没勾时添加键置灰", () => {
    const out = render([]);
    expect(out).toContain(machinesText.addTitle);
    expect(out).toContain(machinesText.singleUser);
    expect(out).toContain("看到进程列表");
    expect(out).toMatch(/<button[^>]*disabled[^>]*>添加<\/button>/);
  });

  it("列表：名字、别名、状态、上次连上、没确认清掉的进程数；详情里放弃进程、删除置灰写原因", () => {
    const m = mv({
      link: { state: "offline", reason: "连接断了", since: AT },
      unconfirmed: [{ id: "prc_1", category: "lost", ownerKind: "agent", agentId: null, agentTitle: null, updatedAt: AT }],
      runningProcesses: 1,
    });
    const out = render([m]);
    expect(out).toContain("gpu1");
    expect(out).toContain("连不上（连接断了）");
    expect(out).toContain("有 1 个进程没确认清掉");
    expect(out).toContain(machinesText.abandon);
    expect(out).toContain("还有 1 个进程没确认清掉");
    expect(out).toContain(machinesText.installSdk);
  });

  it("指纹确认卡：核对命令、新旧指纹对照；身份变了的对照和确认键", () => {
    const out = render([
      mv({
        pendingHostKeys: [FP("B")],
        link: { state: "host_key_changed", reason: null, since: AT },
        pendingIdentity: { machineIdHash: "f".repeat(64), uid: 0 },
      }),
    ]);
    expect(out).toContain(machinesText.hostKeyChangedTitle);
    expect(out).toContain(FP("A"));
    expect(out).toContain(FP("B"));
    expect(out).toContain("ssh-keygen -lf");
    expect(HOST_KEY_CHECK_COMMAND).toContain("/etc/ssh/ssh_host_*_key.pub");
    expect(out).toContain(machinesText.hostKeyConfirm);
    expect(out).toContain(machinesText.identityTitle);
    expect(out).toContain("f".repeat(64));
    expect(out).toContain(machinesText.identityConfirm);
  });

  it("检测表：每项缺了给命令和复制键，没核对过的只给文档；重新检测；CC Switch 一句话", () => {
    const out = render([
      mv({
        checks: [
          { item: "node", required: "≥ 22", status: "ok", detail: "24.1.0（/usr/bin/node）", hint: null, blocking: false },
          {
            item: "codex",
            required: "照本机的版本要求",
            status: "missing",
            detail: "没找到",
            hint: { item: "codex", family: "apt", command: "npm install -g @openai/codex", docUrl: "https://github.com/openai/codex", verified: true, note: null },
            blocking: false,
          },
          {
            item: "claude",
            required: "≥ 2.1.261",
            status: "missing",
            detail: "没找到",
            hint: { item: "claude", family: "apt", command: null, docUrl: "https://code.claude.com/docs/en/setup", verified: false, note: null },
            blocking: false,
          },
        ],
      }),
    ]);
    expect(out).toContain("npm install -g @openai/codex");
    expect(out).toContain(machinesText.copy);
    expect(out).toContain(machinesText.unverified);
    expect(out).toContain(machinesText.refresh);
    expect(out).toContain("CC Switch");
    expect(out).toContain(machinesText.settingsTitle);
    expect(out).toContain("HTTPS_PROXY");
  });

  it("检测表里有 codex、claude 的登录状态两行（13.1）：已登录、没登录、未知", () => {
    const required = "能用（OpenDots 只检测，登录由你在服务器上管）";
    const out = render([
      mv({
        checks: [
          { item: "codex_login", required, status: "ok", detail: "已登录（ChatGPT）", hint: null, blocking: false },
          { item: "claude_login", required, status: "unknown", detail: "claude 没有可靠的只读登录检查命令，登录状态未知（只看了装没装、版本）", hint: null, blocking: false },
        ],
      }),
    ]);
    expect(out).toContain("codex 登录");
    expect(out).toContain("claude 登录");
    expect(out).toContain("已登录（ChatGPT）");
    expect(out).toContain("登录状态未知");
    expect(out).not.toContain("codex_login");
  });
});

describe("本机的 ssh 程序（14.1，第 20 节第 15 题，EDGE-1）", () => {
  it("核对：为空用默认的；要是本机这种系统的绝对路径", () => {
    expect(sshProgramProblem("", "linux")).toBeNull();
    expect(sshProgramProblem("  ", "win32")).toBeNull();
    expect(sshProgramProblem("/usr/local/bin/ssh", "linux")).toBeNull();
    expect(sshProgramProblem("ssh", "linux")).toContain("绝对路径");
    expect(sshProgramProblem("C:\\Program Files\\OpenSSH\\ssh.exe", "linux")).toContain("绝对路径");
    expect(sshProgramProblem("C:\\Program Files\\OpenSSH\\ssh.exe", "win32")).toBeNull();
    expect(sshProgramProblem("\\\\srv\\tools\\ssh.exe", "win32")).toBeNull();
    expect(sshProgramProblem("/usr/bin/ssh", "win32")).toContain("绝对路径");
    expect(sshProgramProblem("ssh.exe", "win32")).toContain("C:\\Program Files");
    // 还不知道本机是什么系统：两种写法都认
    expect(sshProgramProblem("/usr/bin/ssh", null)).toBeNull();
    expect(sshProgramProblem("D:/ssh/ssh.exe", null)).toBeNull();
    expect(sshProgramProblem("/a\nb", "linux")).toContain("换行");
  });

  it("机器页上有这一项，显示设置里存的值；Windows 上写明默认是系统自带的", () => {
    const out = ssr((qc) => {
      qc.setQueryData(qk.machines(), { items: [], nextCursor: null });
      qc.setQueryData(qk.runtimes(), { items: [], nextCursor: null });
      qc.setQueryData(qk.settings(), { ...DEFAULT_SETTINGS, remote: { sshProgram: "C:\\Program Files\\OpenSSH\\ssh.exe" } });
      qc.setQueryData(qk.system(), { platform: "win32" });
    })(createElement(MachinesSettings, { itemId: null }));
    expect(out).toContain(machinesText.sshProgramTitle);
    expect(out).toContain("C:\\Program Files\\OpenSSH\\ssh.exe");
    expect(out).toContain("System32\\OpenSSH\\ssh.exe");
  });

  it("设置结构有这一项（默认为空），外部程序令牌改不了", () => {
    expect(DEFAULT_SETTINGS.remote.sshProgram).toBeNull();
    expect(isClientForbiddenSettingPath("remote.sshProgram")).toBe(true);
    expect(commands.settingsUpdate({ remote: { sshProgram: "/opt/ssh" } })).toMatchObject({ method: "PATCH", path: "/settings", body: { patch: { remote: { sshProgram: "/opt/ssh" } } } });
  });
});
