// SPDX-License-Identifier: GPL-3.0-or-later
// 假 ssh 认的命令行（m7-spec 14.1、14.2）：正好是那一套才认，多一个少一个都不认。
import { describe, expect, it } from "vitest";
import {
  checkSshArgv,
  connectSshArgv,
  decodeKnownHostsPath,
  encodeKnownHostsPath,
  fingerprintSshArgv,
  SSH_FIXED_OPTIONS,
  sshEnvProblems,
} from "../src/fake-remote.ts";

const KH = "/data/remote/known_hosts";
const MID = "mch_0193a1b2c3d4";
const base = (command: "probe" | "main" = "main", port: number | null = null) =>
  connectSshArgv({ ssh: "/usr/bin/ssh", alias: "box", knownHostsFile: KH, machineId: MID, command, port }).slice(1);

describe("connect（14.1）", () => {
  it("规格那一套：认，解出别名、命令、known_hosts、HostKeyAlias", () => {
    const r = checkSshArgv(base(), { knownHostsFile: KH, machineId: MID });
    expect(r).toMatchObject({ ok: true, profile: "connect", command: "main", alias: "box", port: null, knownHostsFile: KH, hostKeyAlias: MID });
    expect(checkSshArgv(base("probe", 2222))).toMatchObject({ ok: true, command: "probe", port: 2222 });
  });

  it("拼出来的顺序照 14.1，每个 -o 正好一次", () => {
    const a = base();
    expect(a.slice(0, 3)).toEqual(["-T", "-e", "none"]);
    expect(a.slice(-3)).toEqual(["--", "box", "sh .opendots-remote/run.sh"]);
    const opts = a.filter((_, i) => a[i - 1] === "-o").map((s) => s.split("=")[0]);
    expect(opts).toEqual(["BatchMode", "StrictHostKeyChecking", "UserKnownHostsFile", "GlobalKnownHostsFile", "HostKeyAlias", ...Object.keys(SSH_FIXED_OPTIONS).slice(2)]);
  });

  it.each([
    ["少一个 -o", (a: string[]) => a.filter((_, i) => a[i] !== "ForwardAgent=no" && a[i + 1] !== "ForwardAgent=no")],
    ["多一个 -o", (a: string[]) => ["-o", "Compression=yes", ...a]],
    ["重复的 -o", (a: string[]) => ["-o", "BatchMode=yes", ...a]],
    ["值不对", (a: string[]) => a.map((s) => (s === "ServerAliveCountMax=4" ? "ServerAliveCountMax=3" : s))],
    ["键的大小写不对", (a: string[]) => a.map((s) => (s === "BatchMode=yes" ? "batchmode=yes" : s))],
    ["-o 连写", (a: string[]) => a.flatMap((s, i) => (a[i + 1] === "LogLevel=ERROR" ? [] : s === "LogLevel=ERROR" ? ["-oLogLevel=ERROR"] : [s]))],
    ["多一个 -v", (a: string[]) => ["-v", ...a]],
    ["少了 -T", (a: string[]) => a.slice(1)],
    ["-e 不是 none", (a: string[]) => a.map((s, i) => (a[i - 1] === "-e" ? "~" : s))],
    ["没有 --", (a: string[]) => a.filter((s) => s !== "--")],
    ["远端命令拆成两个参数", (a: string[]) => [...a.slice(0, -1), "sh", ".opendots-remote/run.sh"]],
    ["别的远端命令", (a: string[]) => [...a.slice(0, -1), "bash -s"]],
    ["别名以 - 开头", (a: string[]) => [...a.slice(0, -2), "-oProxyCommand=x", a.at(-1)!]],
    ["端口不对", (a: string[]) => [...a.slice(0, -3), "-p", "70000", ...a.slice(-3)]],
    ["StrictHostKeyChecking=accept-new", (a: string[]) => a.map((s) => (s === "StrictHostKeyChecking=yes" ? "StrictHostKeyChecking=accept-new" : s))],
    ["少了 GlobalKnownHostsFile", (a: string[]) => a.filter((_, i) => !a[i]!.startsWith("GlobalKnownHostsFile=") && !a[i + 1]?.startsWith("GlobalKnownHostsFile="))],
    ["GlobalKnownHostsFile 不是空设备", (a: string[]) => a.map((s) => (s.startsWith("GlobalKnownHostsFile=") ? "GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts" : s))],
  ])("%s：不认", (_name, mutate) => {
    const r = checkSshArgv(mutate(base()));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.length).toBeGreaterThan(0);
  });

  it("给了期望的 known_hosts、机器编号：对不上不认", () => {
    expect(checkSshArgv(base(), { knownHostsFile: "/other/known_hosts" }).ok).toBe(false);
    expect(checkSshArgv(base(), { machineId: "mch_other" }).ok).toBe(false);
  });
});

describe("UserKnownHostsFile 的写法（14.1）", () => {
  it("% 转成 %%，带空格加双引号；解回来一样", () => {
    for (const p of ["/data/remote/known_hosts", "/data dir/remote/known_hosts", "/d%ata/100%/kh", "C:\\Users\\a b\\AppData\\OpenDots\\remote\\known_hosts"]) {
      const enc = encodeKnownHostsPath(p);
      expect(decodeKnownHostsPath(enc)).toEqual({ path: p });
      const r = checkSshArgv(connectSshArgv({ ssh: "ssh", alias: "box", knownHostsFile: p, machineId: MID, command: "main" }).slice(1), { knownHostsFile: p });
      expect(r.ok).toBe(true);
    }
    expect(encodeKnownHostsPath("/a b/%h")).toBe('"/a b/%%h"');
  });

  it("没转义的 %、没加引号的空格、相对路径：不认", () => {
    expect(decodeKnownHostsPath("/data/%h/known_hosts")).toHaveProperty("problem");
    expect(decodeKnownHostsPath("/data dir/known_hosts")).toHaveProperty("problem");
    expect(decodeKnownHostsPath('"/data dir/known_hosts')).toHaveProperty("problem");
    expect(decodeKnownHostsPath("known_hosts")).toHaveProperty("problem");
  });
});

describe("fingerprint（14.2）", () => {
  const fp = (nul?: "NUL") =>
    fingerprintSshArgv({ ssh: "ssh", alias: "box", tempKnownHostsFile: "/tmp/kh-1", machineId: MID, ...(nul ? { nullDevice: nul } : {}) }).slice(1);
  it("accept-new、临时 known_hosts、HostKeyAlias、HashKnownHosts=no、PreferredAuthentications=none，远端命令 exit", () => {
    expect(checkSshArgv(fp())).toMatchObject({ ok: true, profile: "fingerprint", command: "fingerprint", knownHostsFile: "/tmp/kh-1", hostKeyAlias: MID });
    expect(checkSshArgv(fp("NUL")).ok).toBe(true);
  });
  it("没有 HostKeyAlias、没有 HashKnownHosts=no、StrictHostKeyChecking=yes：不认", () => {
    expect(checkSshArgv(fp().filter((s, i, a) => !s.startsWith("HostKeyAlias=") && !a[i + 1]?.startsWith("HostKeyAlias="))).ok).toBe(false);
    expect(checkSshArgv(fp().filter((s, i, a) => !s.startsWith("HashKnownHosts=") && !a[i + 1]?.startsWith("HashKnownHosts="))).ok).toBe(false);
    expect(checkSshArgv(fp().map((s) => (s === "StrictHostKeyChecking=accept-new" ? "StrictHostKeyChecking=yes" : s))).ok).toBe(false);
  });
  it("connect 的那一套配 exit：不认", () => {
    expect(checkSshArgv([...base().slice(0, -1), "exit"]).ok).toBe(false);
  });
});

describe("环境变量白名单（14.1）", () => {
  it("白名单里的不报，别的逐个报", () => {
    expect(sshEnvProblems(["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "LANG", "SystemRoot", "USERPROFILE"])).toEqual([]);
    expect(sshEnvProblems(["PATH", "OPENDOTS_MASTER_KEY", "OPENAI_API_KEY"])).toHaveLength(2);
  });
});
