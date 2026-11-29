// SPDX-License-Identifier: GPL-3.0-or-later
// 假 ssh 认的命令行（m7-spec 14.1、14.2）。假 ssh 收到的参数必须正好是这一套，多一个少一个都失败。
// C1 的 S/remote/ssh.ts 照 14.1 拼；这里是测试台这一侧的独立写法，两边对不上就是 ssh.ts 拼错了（或者规格改了这里没跟）。
//
// 三种用法：
//   - connect：14.1 原样。远端命令 `sh -s`（探测、安装）或 `sh .opendots-remote/run.sh`（主连接）。
//   - connect 比 14.1 多一项 GlobalKnownHostsFile=/dev/null（Windows 上 NUL）：C1 的对抗复核加的（S/remote/ssh.ts 的 commonOptions），
//     不然系统的 known_hosts 里通配的行能匹配 HostKeyAlias，绕开"只认你确认过的密钥"。
//   - fingerprint：14.2 拿主机指纹。在 connect 那一套上改：StrictHostKeyChecking=accept-new、UserKnownHostsFile=<临时文件>，
//     另加 HashKnownHosts=no 和 PreferredAuthentications=none。远端命令 `exit`。HostKeyAlias 照旧带着（机器编号），
//     临时文件里的主机名一栏就是机器编号，C1 的 fetchHostKeys 按它找（S/remote/fingerprint.ts）。
//     规格 14.2 没逐项列；X9 实测的那条命令没带 HostKeyAlias，C2 合并时改成照 C1 的 fingerprintArgs。
//
// 形式上也是死的：-o 一律分成两个参数（`-o`、`键=值`），键的大小写照规格；`-e none`、`-p <端口>` 也是两个参数；
// `--` 之后正好两个：别名、远端命令（一个参数，不拆开）。

/** 14.1 里值固定的 -o（不含 UserKnownHostsFile、HostKeyAlias）。 */
export const SSH_FIXED_OPTIONS: Readonly<Record<string, string>> = Object.freeze({
  BatchMode: "yes",
  StrictHostKeyChecking: "yes",
  UpdateHostKeys: "no",
  ForwardAgent: "no",
  ForwardX11: "no",
  ClearAllForwardings: "yes",
  PermitLocalCommand: "no",
  ControlMaster: "no",
  ControlPath: "none",
  RemoteCommand: "none",
  RequestTTY: "no",
  ServerAliveInterval: "15",
  ServerAliveCountMax: "4",
  ConnectTimeout: "20",
  LogLevel: "ERROR",
});

/** GlobalKnownHostsFile 认的值（系统的空设备）。 */
export const NULL_DEVICES: readonly string[] = ["/dev/null", "NUL"];

/** 固定的远端命令（14.1）。 */
export const REMOTE_COMMANDS = Object.freeze({
  probe: "sh -s",
  main: "sh .opendots-remote/run.sh",
  fingerprint: "exit",
});
export type RemoteCommandKind = keyof typeof REMOTE_COMMANDS;

export type SshProfile = "connect" | "fingerprint";

/** ssh 的环境变量白名单（14.1）：Linux 一组，Windows 另加一组。 */
export const SSH_ENV_ALLOW: readonly string[] = ["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "LANG"];
export const SSH_ENV_ALLOW_WIN32: readonly string[] = ["SystemRoot", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData"];

/** 按 14.1 写 UserKnownHostsFile 的值：`%` 转成 `%%`，带空格加双引号。 */
export function encodeKnownHostsPath(p: string): string {
  const v = p.replaceAll("%", "%%");
  return /\s/.test(v) ? `"${v}"` : v;
}

/** 反过来：去引号、`%%` 换回 `%`。不合格（没加引号的空格、别的 % 记号、引号不配对、带 NUL 换行）返回问题。 */
export function decodeKnownHostsPath(v: string): { path: string } | { problem: string } {
  let s = v;
  if (s.startsWith('"') || s.endsWith('"')) {
    if (!(s.length >= 2 && s.startsWith('"') && s.endsWith('"'))) return { problem: `UserKnownHostsFile 的引号不配对：${v}` };
    s = s.slice(1, -1);
    if (s.includes('"')) return { problem: `UserKnownHostsFile 里有多余的引号：${v}` };
  } else if (/\s/.test(s)) {
    return { problem: `UserKnownHostsFile 带空格却没加双引号（ssh 会当成几个文件）：${v}` };
  }
  if (/[\0\r\n]/.test(s)) return { problem: "UserKnownHostsFile 含 NUL 或换行" };
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== "%") {
      out += c;
      continue;
    }
    if (s[i + 1] === "%") {
      out += "%";
      i++;
      continue;
    }
    return { problem: `UserKnownHostsFile 里有没转义的 %（ssh 会当成 %${s[i + 1] ?? ""} 记号展开）：${v}` };
  }
  if (!isAbsoluteAny(out)) return { problem: `UserKnownHostsFile 不是绝对路径：${out}` };
  return { path: out };
}

function isAbsoluteAny(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** HostKeyAlias（机器编号）认的样子。 */
export const HOST_KEY_ALIAS_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** ssh 别名：不以 - 开头，不含空白和控制字符。 */
export const SSH_ALIAS_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@:%+-]{0,254}$/;

export interface SshArgvInput {
  /** ssh 程序（命令行的第 0 个）。 */
  ssh: string;
  alias: string;
  port?: number | null;
}

/** 照 14.1 拼一条连接用的命令行（测试的期望值；假 ssh 认它）。第一个元素是 ssh 程序。 */
export function connectSshArgv(o: SshArgvInput & { knownHostsFile: string; machineId: string; command: "probe" | "main"; nullDevice?: "/dev/null" | "NUL" }): string[] {
  const opts: [string, string][] = [
    ["BatchMode", SSH_FIXED_OPTIONS.BatchMode!],
    ["StrictHostKeyChecking", SSH_FIXED_OPTIONS.StrictHostKeyChecking!],
    ["UserKnownHostsFile", encodeKnownHostsPath(o.knownHostsFile)],
    ["GlobalKnownHostsFile", o.nullDevice ?? "/dev/null"],
    ["HostKeyAlias", o.machineId],
    ...Object.entries(SSH_FIXED_OPTIONS).filter(([k]) => k !== "BatchMode" && k !== "StrictHostKeyChecking"),
  ];
  return assemble(o, opts, REMOTE_COMMANDS[o.command]);
}

/** 14.2 拿指纹用的命令行（见文件开头）。 */
export function fingerprintSshArgv(o: SshArgvInput & { tempKnownHostsFile: string; machineId: string; nullDevice?: "/dev/null" | "NUL" }): string[] {
  const opts: [string, string][] = Object.entries(SSH_FIXED_OPTIONS).map(([k, v]) => [k, k === "StrictHostKeyChecking" ? "accept-new" : v]);
  opts.splice(
    2,
    0,
    ["UserKnownHostsFile", encodeKnownHostsPath(o.tempKnownHostsFile)],
    ["GlobalKnownHostsFile", o.nullDevice ?? "/dev/null"],
    ["HostKeyAlias", o.machineId],
  );
  opts.push(["HashKnownHosts", "no"], ["PreferredAuthentications", "none"]);
  return assemble(o, opts, REMOTE_COMMANDS.fingerprint);
}

function assemble(o: SshArgvInput, opts: [string, string][], command: string): string[] {
  const out = [o.ssh, "-T", "-e", "none"];
  for (const [k, v] of opts) out.push("-o", `${k}=${v}`);
  if (o.port !== undefined && o.port !== null) out.push("-p", String(o.port));
  out.push("--", o.alias, command);
  return out;
}

export interface ParsedSshArgv {
  profile: SshProfile;
  command: RemoteCommandKind;
  alias: string;
  port: number | null;
  /** 解码后的 UserKnownHostsFile。 */
  knownHostsFile: string;
  /** HostKeyAlias（机器编号）。 */
  hostKeyAlias: string;
  options: Record<string, string>;
}

export type SshArgvCheck = ({ ok: true } & ParsedSshArgv) | { ok: false; problems: string[] };

export interface SshArgvExpect {
  /** 给了就必须相等（connect 的 UserKnownHostsFile）。 */
  knownHostsFile?: string;
  /** 给了就必须相等（connect 的 HostKeyAlias）。 */
  machineId?: string;
}

/** 核对参数（不含第 0 个 ssh 程序）。 */
export function checkSshArgv(args: readonly string[], expect: SshArgvExpect = {}): SshArgvCheck {
  const problems: string[] = [];
  const options: Record<string, string> = {};
  let sawT = false;
  let sawE = false;
  let port: number | null = null;
  let sawPort = false;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "-T") {
      if (sawT) problems.push("-T 出现了不止一次");
      sawT = true;
    } else if (a === "-e") {
      const v = args[++i];
      if (sawE) problems.push("-e 出现了不止一次");
      sawE = true;
      if (v !== "none") problems.push(`-e 的值应是 none，是 ${v ?? "（没有）"}`);
    } else if (a === "-p") {
      const v = args[++i];
      if (sawPort) problems.push("-p 出现了不止一次");
      sawPort = true;
      const n = v !== undefined && /^[0-9]{1,5}$/.test(v) ? Number(v) : NaN;
      if (!(n >= 1 && n <= 65535)) problems.push(`-p 的值不是 1～65535 的端口：${v ?? "（没有）"}`);
      else port = n;
    } else if (a === "-o") {
      const v = args[++i];
      if (v === undefined) {
        problems.push("-o 后面没有值");
        continue;
      }
      const eq = v.indexOf("=");
      if (eq <= 0) {
        problems.push(`-o 的值应是 键=值：${v}`);
        continue;
      }
      const k = v.slice(0, eq);
      if (k in options) problems.push(`-o ${k} 出现了不止一次`);
      options[k] = v.slice(eq + 1);
    } else {
      problems.push(`多出来的参数：${a}`);
    }
  }
  if (!sawT) problems.push("少了 -T");
  if (!sawE) problems.push("少了 -e none");
  const rest = i < args.length ? args.slice(i + 1) : null;
  if (rest === null) {
    problems.push("少了 --");
    return { ok: false, problems };
  }
  if (rest.length !== 2) {
    problems.push(`-- 后面应正好是 别名、远端命令 两个参数，是 ${rest.length} 个：${JSON.stringify(rest)}`);
    return { ok: false, problems };
  }
  const [alias, cmd] = rest as [string, string];
  if (!SSH_ALIAS_RE.test(alias)) problems.push(`别名不合格：${JSON.stringify(alias)}`);
  const command = (Object.keys(REMOTE_COMMANDS) as RemoteCommandKind[]).find((k) => REMOTE_COMMANDS[k] === cmd);
  if (command === undefined) {
    problems.push(`远端命令不是固定的三个之一：${JSON.stringify(cmd)}`);
    return { ok: false, problems };
  }
  const profile: SshProfile = command === "fingerprint" ? "fingerprint" : "connect";

  // 期望的 -o 集合
  const want: Record<string, string | null> = { ...SSH_FIXED_OPTIONS, UserKnownHostsFile: null, GlobalKnownHostsFile: null, HostKeyAlias: expect.machineId ?? null };
  if (profile === "fingerprint") {
    want.StrictHostKeyChecking = "accept-new";
    want.HashKnownHosts = "no";
    want.PreferredAuthentications = "none";
  }
  for (const k of Object.keys(want)) if (!(k in options)) problems.push(`少了 -o ${k}`);
  for (const k of Object.keys(options)) if (!(k in want)) problems.push(`多出来的 -o ${k}=${options[k]}`);
  for (const [k, v] of Object.entries(want)) {
    if (v !== null && k in options && options[k] !== v) problems.push(`-o ${k} 应是 ${v}，是 ${options[k]}`);
  }
  if ("HostKeyAlias" in options && !HOST_KEY_ALIAS_RE.test(options.HostKeyAlias!)) {
    problems.push(`HostKeyAlias 不合格：${options.HostKeyAlias}`);
  }
  if ("GlobalKnownHostsFile" in options && !NULL_DEVICES.includes(options.GlobalKnownHostsFile!)) {
    problems.push(`GlobalKnownHostsFile 应是 /dev/null（Windows 上 NUL），是 ${options.GlobalKnownHostsFile}`);
  }
  let knownHostsFile = "";
  if ("UserKnownHostsFile" in options) {
    const d = decodeKnownHostsPath(options.UserKnownHostsFile!);
    if ("problem" in d) problems.push(d.problem);
    else {
      knownHostsFile = d.path;
      if (profile === "connect" && expect.knownHostsFile !== undefined && d.path !== expect.knownHostsFile) {
        problems.push(`UserKnownHostsFile 应是 ${expect.knownHostsFile}，是 ${d.path}`);
      }
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, profile, command, alias, port, knownHostsFile, hostKeyAlias: options.HostKeyAlias!, options };
}

/** ssh 进程拿到的环境变量名里不在白名单上的（14.1）。Windows 那组也算在白名单里（Windows 模拟时本机照 Windows 给）。 */
export function sshEnvProblems(names: readonly string[]): string[] {
  const allow = new Set([...SSH_ENV_ALLOW, ...SSH_ENV_ALLOW_WIN32]);
  return names.filter((n) => !allow.has(n)).map((n) => `环境变量 ${n} 不在 ssh 的白名单里`);
}
