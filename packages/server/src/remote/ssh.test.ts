// SPDX-License-Identifier: GPL-3.0-or-later
// ssh 命令行（m7-spec 14.1、14.2）、环境白名单、Windows 的 Job（经假 odjob）、短命连接的超时和超量。
import { readFile, rm } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { windowsSplit } from "../process/quote.ts";
import {
  assertSshMachineId,
  classifySshFailure,
  fingerprintArgs,
  resolveSshProgram,
  SSH_PROGRAM_SETTING,
  runShortSsh,
  spawnSsh,
  SshSpawnTimeoutError,
  sshAliasProblem,
  sshArgs,
  sshEnv,
  SshConfigError,
  sshPathOption,
  sshSibling,
  StderrTail,
  type SshTarget,
} from "./ssh.ts";
import { writeExec } from "./test-fixtures.ts";

const linux = process.platform === "linux";

const T: SshTarget = {
  program: "/usr/bin/ssh",
  alias: "gpu1",
  port: null,
  machineId: "mch_01HXYZ",
  knownHostsPath: "/data/remote/known_hosts",
  platform: "linux",
};

/** 14.1 原样抄下来的那一套，加上 GlobalKnownHostsFile=<空设备>（不让系统的 known_hosts 里通配的行、@cert-authority 匹配 HostKeyAlias）。 */
const SPEC_OPTIONS = [
  "-T", "-e", "none",
  "-o", "BatchMode=yes",
  "-o", "StrictHostKeyChecking=yes",
  "-o", "UserKnownHostsFile=/data/remote/known_hosts",
  "-o", "GlobalKnownHostsFile=/dev/null",
  "-o", "HostKeyAlias=mch_01HXYZ",
  "-o", "UpdateHostKeys=no",
  "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes",
  "-o", "PermitLocalCommand=no",
  "-o", "ControlMaster=no", "-o", "ControlPath=none",
  "-o", "RemoteCommand=none", "-o", "RequestTTY=no",
  "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
  "-o", "ConnectTimeout=20", "-o", "LogLevel=ERROR",
];

describe("命令行（14.1）", () => {
  it("探测、安装和主连接：14.1 那一套，一个不多一个不少", () => {
    expect(sshArgs(T, "script")).toEqual([...SPEC_OPTIONS, "--", "gpu1", "sh -s"]);
    expect(sshArgs(T, "main")).toEqual([...SPEC_OPTIONS, "--", "gpu1", "sh .opendots-remote/run.sh"]);
    expect(sshArgs({ ...T, port: 2222, alias: "me@10.0.0.5" }, "main")).toEqual([...SPEC_OPTIONS, "-p", "2222", "--", "me@10.0.0.5", "sh .opendots-remote/run.sh"]);
    const win = sshArgs({ ...T, platform: "win32", knownHostsPath: "C:\\od\\known_hosts" }, "main");
    expect(win).toContain("GlobalKnownHostsFile=NUL");
    expect(win).not.toContain("GlobalKnownHostsFile=/dev/null");
  });

  it("拿指纹（14.2）：临时 known_hosts、accept-new、不认证、远端命令 exit", () => {
    const a = fingerprintArgs(T, "/tmp/fp/known_hosts");
    expect(a).toContain("StrictHostKeyChecking=accept-new");
    expect(a).not.toContain("StrictHostKeyChecking=yes");
    expect(a).toContain("UserKnownHostsFile=/tmp/fp/known_hosts");
    expect(a).toContain("PreferredAuthentications=none");
    expect(a.filter((x) => x.startsWith("GlobalKnownHostsFile="))).toEqual(["GlobalKnownHostsFile=/dev/null"]);
    expect(a).toContain("HashKnownHosts=no");
    expect(a).toContain("BatchMode=yes");
    expect(a).toContain("HostKeyAlias=mch_01HXYZ");
    expect(a.slice(-3)).toEqual(["--", "gpu1", "exit"]);
    expect(fingerprintArgs({ ...T, platform: "win32", knownHostsPath: "C:\\x" }, "C:\\Temp\\fp\\kh")).toContain("GlobalKnownHostsFile=NUL");
  });

  it.each([
    ["gpu1", null],
    ["user@host.example.com", null],
    ["user@10.0.0.1", null],
    ["me@[::1]", null],
    ["host-1_a", null],
    ["", "空"],
    ["-oProxyCommand=evil", "-"],
    ["a b", "只能"],
    ["a@b@c", "@"],
    ["@host", "@"],
    ["user@-host", "-"],
    ["ssh://host", "只能"],
    ["h%n", "只能"],
    ["h\nx", "只能"],
    ["a".repeat(256), "太长"],
  ])("别名 %j", (alias, problem) => {
    const p = sshAliasProblem(alias);
    if (problem === null) expect(p).toBeNull();
    else expect(p).toContain(problem);
  });

  it("别名、端口、机器编号不合格时拼不出命令行", () => {
    expect(() => sshArgs({ ...T, alias: "-x" }, "main")).toThrow(SshConfigError);
    expect(() => sshArgs({ ...T, port: 0 }, "main")).toThrow(SshConfigError);
    expect(() => sshArgs({ ...T, port: 65536 }, "main")).toThrow(SshConfigError);
    expect(() => sshArgs({ ...T, port: 1.5 }, "main")).toThrow(SshConfigError);
    expect(() => assertSshMachineId("a b")).toThrow(SshConfigError);
    expect(() => sshArgs({ ...T, machineId: "x,y" }, "main")).toThrow(SshConfigError);
  });

  it("known_hosts 路径：% 转义、带空白引号时加双引号、${ 拒绝、Windows 换正斜杠", () => {
    expect(sshPathOption("/data/remote/known_hosts", "linux")).toBe("/data/remote/known_hosts");
    expect(sshPathOption("/data/50%/kh", "linux")).toBe("/data/50%%/kh");
    expect(sshPathOption("/my data/kh", "linux")).toBe('"/my data/kh"');
    expect(sshPathOption(`/o'brien/"x"/kh`, "linux")).toBe(`"/o'brien/\\"x\\"/kh"`);
    expect(sshPathOption("/a\\b/kh", "linux")).toBe('"/a\\\\b/kh"');
    expect(sshPathOption("C:\\Users\\Me\\AppData\\Roaming\\OpenDots\\remote\\known_hosts", "win32")).toBe("C:/Users/Me/AppData/Roaming/OpenDots/remote/known_hosts");
    expect(sshPathOption("C:\\Users\\Jo Smith\\od\\kh", "win32")).toBe('"C:/Users/Jo Smith/od/kh"');
    expect(() => sshPathOption("/a/${HOME}/kh", "linux")).toThrow(SshConfigError);
    expect(() => sshPathOption("relative/kh", "linux")).toThrow(SshConfigError);
    expect(() => sshPathOption("/a\nb", "linux")).toThrow(SshConfigError);
    expect(sshArgs({ ...T, knownHostsPath: "/my data/50%/kh" }, "main")).toContain('UserKnownHostsFile="/my data/50%%/kh"');
  });
});

describe("环境变量白名单（14.1）", () => {
  const host = {
    PATH: "/usr/bin",
    HOME: "/home/me",
    USER: "me",
    LOGNAME: "me",
    SSH_AUTH_SOCK: "/run/agent.sock",
    LANG: "C.UTF-8",
    OPENAI_API_KEY: "sk-x",
    OPENDOTS_DATA_DIR: "/data",
    SSH_ASKPASS: "/bin/evil",
    LD_PRELOAD: "/evil.so",
    GIT_SSH_COMMAND: "evil",
  };
  it("Linux：只有六个", () => {
    expect(sshEnv(host, "linux")).toEqual({ PATH: "/usr/bin", HOME: "/home/me", USER: "me", LOGNAME: "me", SSH_AUTH_SOCK: "/run/agent.sock", LANG: "C.UTF-8" });
  });
  it("Windows：多七个系统变量，变量名不区分大小写", () => {
    const env = sshEnv({ Path: "C:\\Windows", SYSTEMROOT: "C:\\Windows", userprofile: "C:\\Users\\me", APPDATA: "a", LOCALAPPDATA: "l", ProgramData: "p", HOMEDRIVE: "C:", HOMEPATH: "\\Users\\me", OPENAI_API_KEY: "x", ComSpec: "cmd" }, "win32");
    expect(env).toEqual({
      PATH: "C:\\Windows",
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\me",
      APPDATA: "a",
      LOCALAPPDATA: "l",
      ProgramData: "p",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\me",
    });
  });
});

describe("ssh 程序", () => {
  const fs = (ok: string[]) => ({ isExecutable: (p: string) => ok.includes(p) });
  it("Linux：PATH 里的 ssh，解析成绝对路径", () => {
    expect(resolveSshProgram({ platform: "linux", hostEnv: { PATH: "/opt/bin:/usr/bin" }, fs: fs(["/usr/bin/ssh"]) })).toBe("/usr/bin/ssh");
    expect(() => resolveSshProgram({ platform: "linux", hostEnv: { PATH: "/opt/bin" }, fs: fs([]) })).toThrow(SshConfigError);
  });
  it("Windows：系统自带的 OpenSSH；机器设置里可以改", () => {
    expect(resolveSshProgram({ platform: "win32", hostEnv: { SystemRoot: "D:\\Win" }, fs: fs(["D:\\Win\\System32\\OpenSSH\\ssh.exe"]) })).toBe("D:\\Win\\System32\\OpenSSH\\ssh.exe");
    const gh = "C:\\Program Files\\OpenSSH\\ssh.exe";
    expect(resolveSshProgram({ platform: "win32", hostEnv: {}, configured: gh, fs: fs([gh]) })).toBe(gh);
    expect(() => resolveSshProgram({ platform: "win32", hostEnv: {}, configured: "ssh.exe", fs: fs(["ssh.exe"]) })).toThrow(/绝对路径/);
    expect(sshSibling(gh, "ssh-keyscan", "win32")).toBe("C:\\Program Files\\OpenSSH\\ssh-keyscan.exe");
    expect(sshSibling("/usr/bin/ssh", "ssh-keyscan", "linux")).toBe("/usr/bin/ssh-keyscan");
  });
  it("找不到时指到网页上真有的那一项（设置 → 机器 → 本机的 ssh 程序，EDGE-1）", () => {
    expect(() => resolveSshProgram({ platform: "linux", hostEnv: { PATH: "/opt/bin" }, fs: fs([]) })).toThrow(SSH_PROGRAM_SETTING);
    expect(() => resolveSshProgram({ platform: "win32", hostEnv: { SystemRoot: "C:\\Windows" }, fs: fs([]) })).toThrow(SSH_PROGRAM_SETTING);
    expect(() => resolveSshProgram({ platform: "linux", hostEnv: { PATH: "/usr/bin" }, configured: "/opt/ssh/bin/ssh", fs: fs(["/usr/bin/ssh"]) })).toThrow(/设置里的 ssh 程序不存在/);
    // 填了就用填的，不看 PATH
    expect(resolveSshProgram({ platform: "linux", hostEnv: { PATH: "/usr/bin" }, configured: "/opt/ssh/bin/ssh", fs: fs(["/usr/bin/ssh", "/opt/ssh/bin/ssh"]) })).toBe("/opt/ssh/bin/ssh");
  });
});

describe("stderr", () => {
  it("只留最后 64 KiB，取出来时打码", () => {
    const t = new StderrTail();
    t.push(Buffer.alloc(100 * 1024, "a"));
    t.push(`token odt_${"A".repeat(43)} end`);
    const s = t.text();
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(64 * 1024);
    expect(s.endsWith("end")).toBe(true);
    expect(s).not.toContain("odt_A");
    expect(t.text((x) => x.replaceAll("token", "‹t›"))).toContain("‹t›");
  });

  it.each([
    ["@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.", "host_key_changed"],
    ["No ED25519 host key is known for mch_x and you have requested strict checking.\nHost key verification failed.", "host_key_unknown"],
    ["me@host: Permission denied (publickey).", "auth_failed"],
    ["ssh: Could not resolve hostname nope: Name or service not known", "unreachable"],
    ["ssh: connect to host 10.0.0.1 port 22: Connection timed out", "unreachable"],
    ["something odd", "other"],
  ])("退出码 255：%j", (stderr, want) => {
    expect(classifySshFailure(255, stderr)).toBe(want);
  });
  it("别的退出码不判断", () => {
    expect(classifySshFailure(1, "Permission denied (publickey).")).toBe("other");
  });
});

describe.skipIf(!linux)("起 ssh", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "odr-ssh-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("Linux：环境只有白名单，stdin、stdout 直通", async () => {
    const ssh = await writeExec(path.join(dir, "ssh-env"), "#!/bin/sh\nenv | sort >&2\ncat\n");
    const r = await runShortSsh(ssh, ["x"], "hello", {
      platform: "linux",
      hostEnv: { PATH: process.env.PATH, HOME: "/home/x", OPENAI_API_KEY: "sk-zzz" },
      timeoutMs: 10_000,
      maxStdout: 1024,
    });
    expect(r.code).toBe(0);
    expect(r.stdout.toString()).toBe("hello");
    expect(r.stderr).not.toContain("OPENAI_API_KEY");
    expect(r.stderr).toContain("HOME=/home/x");
  });

  it("超时就杀掉", async () => {
    const ssh = await writeExec(path.join(dir, "ssh-hang"), "#!/bin/sh\nexec sleep 30\n");
    const t0 = Date.now();
    const r = await runShortSsh(ssh, [], "", { platform: "linux", hostEnv: { PATH: process.env.PATH }, timeoutMs: 300, maxStdout: 1024 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it("stdout 超量就杀掉", async () => {
    const ssh = await writeExec(path.join(dir, "ssh-flood"), "#!/bin/sh\nexec yes flood\n");
    const r = await runShortSsh(ssh, [], "", { platform: "linux", hostEnv: { PATH: process.env.PATH }, timeoutMs: 10_000, maxStdout: 4096 });
    expect(r.overflow).toBe(true);
    expect(r.stdout.length).toBeLessThanOrEqual(4096);
  });

  it("Windows 的做法（假 odjob）：ssh.exe 经 odjob run 放进 Job，命令行按 Windows 规则拼，握手行不进 stderr", async () => {
    const record = path.join(dir, "odjob-record");
    const odjob = await writeExec(
      path.join(dir, "fake-odjob"),
      `#!/bin/sh\nprintf '%s\\n' "$*" > '${record}'\nprintf '%s\\n' "$OPENDOTS_ODJOB_CMDLINE" >> '${record}'\nprintf 'ODJOB1 ok 4242 2026-11-29T00:00:00.0000000Z\\n' >&2\nprintf 'ssh says hi\\n' >&2\nexec cat\n`,
    );
    const program = "C:\\Program Files\\OpenSSH\\ssh.exe";
    const args = sshArgs({ ...T, platform: "win32", program, knownHostsPath: "C:\\Users\\Jo Smith\\od\\known_hosts" }, "main");
    const s = await spawnSsh(program, args, {
      platform: "win32",
      hostEnv: { PATH: process.env.PATH, SystemRoot: "C:\\Windows", OPENAI_API_KEY: "x" },
      odjob: async () => odjob,
      dataDir: "/data/od",
    });
    expect(s.job).toMatch(/^Local\\opendots-[0-9a-f]{8}-ssh-[0-9a-f]{12}$/);
    const err: Buffer[] = [];
    s.stderr.on("data", (c: Buffer) => err.push(c));
    const out: Buffer[] = [];
    s.stdout.on("data", (c: Buffer) => out.push(c));
    s.stdin.end("frames");
    await s.exited;
    await new Promise((r) => setTimeout(r, 50));
    expect(Buffer.concat(out).toString()).toBe("frames");
    expect(Buffer.concat(err).toString()).toBe("ssh says hi\n");
    const [argLine, cmdline] = (await readFile(record, "utf8")).split("\n");
    expect(argLine).toBe(`run ${s.job}`);
    expect(windowsSplit(cmdline!)).toEqual([program, ...args]);
    expect(cmdline).toContain('"UserKnownHostsFile=\\"C:/Users/Jo Smith/od/known_hosts\\""');
  });

  it("Windows：odjob 卡住不给握手行，不一直等；短命连接按超时返回", async () => {
    const odjob = await writeExec(path.join(dir, "fake-odjob-hang"), "#!/bin/sh\nexec sleep 30\n");
    const base = { platform: "win32" as const, hostEnv: { PATH: process.env.PATH }, odjob: async () => odjob, dataDir: "/d" };
    let t0 = Date.now();
    await expect(spawnSsh("C:\\ssh.exe", [], { ...base, handshakeTimeoutMs: 200 })).rejects.toThrow(SshSpawnTimeoutError);
    expect(Date.now() - t0).toBeLessThan(10_000);
    t0 = Date.now();
    const r = await runShortSsh("C:\\ssh.exe", [], "x", { ...base, timeoutMs: 300, maxStdout: 1024 });
    expect(r).toMatchObject({ timedOut: true, code: null });
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it("Windows：odjob 起不来就报错", async () => {
    const odjob = await writeExec(path.join(dir, "fake-odjob-bad"), "#!/bin/sh\nprintf 'ODJOB1 err 2 not found\\n' >&2\nexit 2\n");
    await expect(spawnSsh("C:\\ssh.exe", [], { platform: "win32", hostEnv: { PATH: process.env.PATH }, odjob: async () => odjob, dataDir: "/d" })).rejects.toThrow(/odjob 起 ssh 失败/);
    await expect(spawnSsh("C:\\ssh.exe", [], { platform: "win32", hostEnv: {} })).rejects.toThrow(/odjob/);
  });
});
