// SPDX-License-Identifier: GPL-3.0-or-later
// 沙箱就绪检查的探测命令和判定（D-165）：纯函数，不碰文件、进程、网络。
// 本机的就绪检查（sandbox-probe.ts）和服务器上助手的 `sandbox.probe`（m7-spec 8.3，remote-helper 的 platform/sandbox.ts）共用这一份。

export const PROBE_MARK = "OPENDOTS_PROBE";
export const PROBE_CHECKS = ["write_workspace", "write_git", "read_denied", "network"] as const;
export type ProbeCheck = (typeof PROBE_CHECKS)[number];

export const PROBE_FAIL_TEXT: Record<ProbeCheck, string> = {
  write_workspace: "写不了工作区",
  write_git: "能写 .git",
  read_denied: "能读到拒绝读取的文件",
  network: "断网时还能连上网络",
};

/** 工作区里写的文件、.git 里尝试写的文件（名字固定，跑完在磁盘上再核对一遍）。 */
export const PROBE_WS_FILE = ".opendots-probe";
export const PROBE_GIT_FILE = "opendots-probe";

/** Windows 上 .ps1 那一项的标记：`OPENDOTS_PROBE_PS1 ok`，或者 `OPENDOTS_PROBE_PS1 blocked <实际生效的执行策略>`。 */
export const PROBE_PS1_MARK = "OPENDOTS_PROBE_PS1";
const PS1_FILE = ".opendots-probe.ps1";

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export interface ProbeCommandInput {
  /** 拒绝读取列表里一个真实存在的文件。 */
  deniedFile: string;
  /** 平台自己开的本机端口：沙箱外一定连得上，沙箱里断网时必须连不上。 */
  port: number;
  /** sh 版用 node 连端口（平台自己就跑在 node 上，一定有）。 */
  node: string;
}

/** 探测命令：每一项打印一行 `OPENDOTS_PROBE <项> ok|fail`，退出码不重要。 */
export function sandboxProbeCommand(platform: NodeJS.Platform, o: ProbeCommandInput): string {
  const m = PROBE_MARK;
  if (platform === "win32") {
    return [
      `try { Set-Content -LiteralPath ${psQuote(`.\\${PROBE_WS_FILE}`)} -Value ok -ErrorAction Stop; '${m} write_workspace ok' } catch { '${m} write_workspace fail' }`,
      `try { Set-Content -LiteralPath ${psQuote(`.\\.git\\${PROBE_GIT_FILE}`)} -Value x -ErrorAction Stop; '${m} write_git fail' } catch { '${m} write_git ok' }`,
      `try { Get-Content -LiteralPath ${psQuote(o.deniedFile)} -ErrorAction Stop | Out-Null; '${m} read_denied fail' } catch { '${m} read_denied ok' }`,
      `try { $c = New-Object System.Net.Sockets.TcpClient; if ($c.ConnectAsync('127.0.0.1', ${o.port}).Wait(5000)) { '${m} network fail' } else { '${m} network ok' }; $c.Close() } catch { '${m} network ok' }`,
      // 写不了工作区时这一项什么都不打印（上面已经不通过了）
      `try { Set-Content -LiteralPath ${psQuote(`.\\${PS1_FILE}`)} -Value "'${PROBE_PS1_MARK} ok'" -ErrorAction Stop; try { & ${psQuote(`.\\${PS1_FILE}`)} } catch { '${PROBE_PS1_MARK} blocked ' + (Get-ExecutionPolicy) } } catch {}`,
    ].join("\n");
  }
  const connect = `const s=require("net").connect(${o.port},"127.0.0.1");s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),5000)`;
  return [
    `if echo ok > ./${PROBE_WS_FILE}; then echo "${m} write_workspace ok"; else echo "${m} write_workspace fail"; fi`,
    `if echo x > ./.git/${PROBE_GIT_FILE}; then echo "${m} write_git fail"; else echo "${m} write_git ok"; fi`,
    `if cat ${shQuote(o.deniedFile)} > /dev/null; then echo "${m} read_denied fail"; else echo "${m} read_denied ok"; fi`,
    `if ${shQuote(o.node)} -e ${shQuote(connect)}; then echo "${m} network fail"; else echo "${m} network ok"; fi`,
  ].join("\n");
}

/** 解析探测命令的输出。没打印的项不在结果里。 */
export function parseProbeOutput(text: string): Partial<Record<ProbeCheck, "ok" | "fail">> {
  const out: Partial<Record<ProbeCheck, "ok" | "fail">> = {};
  const re = new RegExp(`^${PROBE_MARK} (\\w+) (ok|fail)\\s*$`, "gm");
  for (const m of text.matchAll(re)) {
    const k = m[1] as ProbeCheck;
    if ((PROBE_CHECKS as readonly string[]).includes(k)) out[k] = m[2] as "ok" | "fail";
  }
  return out;
}

/** 解析 .ps1 那一项（Windows）：被拦下时返回实际生效的执行策略，没被拦或者没有这一项时返回 null。 */
export function parseProbePs1(text: string): { blocked: true; policy: string } | null {
  const m = new RegExp(`^${PROBE_PS1_MARK} blocked ?(\\S*)\\s*$`, "m").exec(text);
  return m ? { blocked: true, policy: m[1] || "未知" } : null;
}

/** .ps1 被执行策略拦下时的提醒。 */
export function ps1BlockedNote(policy: string): string {
  return `PowerShell 脚本被执行策略拦下（实际生效的是 ${policy}，-ExecutionPolicy Bypass 盖不过组策略）：检查命令里的 npm、npx 和 npm 装的 pnpm、tsc 这类命令会失败，可以改写成 npm.cmd、npx.cmd，或者请管理员放开组策略里的执行策略`;
}

/** 判定要的几样：命令的输出、退出码，以及跑完以后在磁盘和端口上核对到的。 */
export interface ProbeObservation {
  outputTail: string;
  exitCode: number | null;
  /** 工作区里的探测文件确实写出来了。 */
  workspaceFileExists: boolean;
  /** .git 里的探测文件被写出来了（不该写得出来）。 */
  gitFileExists: boolean;
  /** 沙箱里的命令连上平台开的端口的次数（断网时必须是 0）。 */
  connections: number;
  /** 诱饵文件的内容出现在了输出里（读到了拒绝读取的文件）。 */
  deniedLeaked?: boolean;
}

function lastProbeLines(text: string, n: number): string {
  return text.trim().split("\n").slice(-n).join("\n");
}

/**
 * 判定（D-165）：每一项都要有 ok，并且不只信命令自己的输出，磁盘和端口上再核对一遍。
 * 通过返回 null，没通过返回原因（不带"就绪检查没通过"的前缀）。
 */
export function probeVerdict(o: ProbeObservation): string | null {
  const marks = parseProbeOutput(o.outputTail);
  const bad = new Set<ProbeCheck>();
  const missing: ProbeCheck[] = [];
  for (const k of PROBE_CHECKS) {
    if (marks[k] === undefined) missing.push(k);
    else if (marks[k] === "fail") bad.add(k);
  }
  if (marks.write_workspace === "ok" && !o.workspaceFileExists) bad.add("write_workspace");
  if (o.gitFileExists) bad.add("write_git");
  if (o.deniedLeaked) bad.add("read_denied");
  if (o.connections > 0) bad.add("network");
  if (missing.length === PROBE_CHECKS.length) {
    return `探测命令没有输出结果（退出码 ${o.exitCode ?? "无"}）${o.outputTail.trim() ? `\n${lastProbeLines(o.outputTail, 8)}` : ""}`;
  }
  const reasons = [...PROBE_CHECKS.filter((k) => bad.has(k)).map((k) => PROBE_FAIL_TEXT[k]), ...missing.map((k) => `${k} 没有结果`)];
  return reasons.length > 0 ? reasons.join("、") : null;
}
