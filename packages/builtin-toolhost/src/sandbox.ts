// SPDX-License-Identifier: GPL-3.0-or-later
// D-358/D-359：生成工具宿主启动计划及显式探测；不启动模型，不继承平台环境。
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { ToolError, type ToolHostConfig } from "./protocol.ts";
import { managedHostLayout } from "./host-layout.ts";

export interface SandboxLaunchInput {
  nodePath: string;
  entryPath: string;
  /** 调用者提供已找到的绝对路径；本模块不查 PATH 或自动安装。 */
  bwrapPath?: string;
  platform?: NodeJS.Platform;
  /** 额外空文件遮盖管道的起始 FD（必须为 >= 3 的整数，默认 3；经 Linux 进程管理器包装时用 4 以避开 fd 3 的 cgroup 握手）。 */
  firstExtraFd?: number;
}
export interface SandboxLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** 空内容管道起始 FD（默认 3，经 Linux 受管包装时为 4）。 */
  readonly firstExtraFd: number;
  /** 空内容管道 FD 从 firstExtraFd 开始；必须结束写端，不占协议 stdin。 */
  readonly extraStdio: readonly "pipe"[];
  readonly mode: "bwrap" | "none";
  /** 不采信 config.sandboxed；只对本模块显式探测通过的这份不可变计划为 true。 */
  readonly sandboxed: boolean;
  readonly effectiveNetwork: boolean;
  readonly requiresProbe: boolean;
  readonly reason: string | null;
}
interface CheckedPath { path: string; directory: boolean; socket: boolean; identity: string }
interface LaunchDetails {
  config: ToolHostConfig;
  input: SandboxLaunchInput;
  prefix: string[];
  paths: CheckedPath[];
  aliases: { original: string; canonical: string }[];
}
const plans = new WeakMap<SandboxLaunch, LaunchDetails>();
const invalid = (message: string): never => { throw new ToolError("invalid_config", message); };
function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);
const identity = (s: Awaited<ReturnType<typeof lstat>>) => `${s.dev}:${s.ino}:${s.mode}:${s.isDirectory() ? "dir" : `${s.size}:${s.mtimeMs}:${s.ctimeMs}`}`;
const ENV_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "TEMP", "TMP", "TMPDIR",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
]);

async function checkedPath(value: string, label: string, directory?: boolean, allowSocket = false): Promise<CheckedPath> {
  if (typeof value !== "string" || value.includes("\0") || !path.isAbsolute(value)) invalid(`${label} 必须是绝对路径`);
  try {
    const canonical = await realpath(value);
    const info = await lstat(canonical);
    if (!info.isFile() && !info.isDirectory() && !(allowSocket && info.isSocket())) invalid(`${label} 不是允许的文件、目录或保护 socket`);
    if (directory !== undefined && info.isDirectory() !== directory) invalid(`${label} 类型不符`);
    return { path: canonical, directory: info.isDirectory(), socket: info.isSocket(), identity: identity(info) };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    return invalid(`${label} 不存在或无法解析，不能忽略其保护规则`);
  }
}

function freezeLaunch(launch: SandboxLaunch, details: LaunchDetails): SandboxLaunch {
  Object.freeze(launch.args); Object.freeze(launch.env); Object.freeze(launch.extraStdio); Object.freeze(launch);
  plans.set(launch, details);
  return launch;
}

/**
 * 不启动进程。mode=bwrap 只是候选，sandboxed=false/effectiveNetwork=true 直到实际探测通过。
 * 保护路径不存在时失败而非跳过；平台应收集存在的可选凭据并在每次派活前重新收集清单。
 */
export async function buildSandboxLaunch(config: ToolHostConfig, input: SandboxLaunchInput): Promise<SandboxLaunch> {
  const platform = input.platform ?? process.platform;
  const firstExtraFd = input.firstExtraFd ?? 3;
  if (!Number.isInteger(firstExtraFd) || firstExtraFd < 3) invalid("firstExtraFd 必须是大于等于 3 的整数");
  if (!["read_only", "ask", "workspace_write", "full_access"].includes(config.preset) || typeof config.network !== "boolean") invalid("档位或联网设置无效");
  const aliases: LaunchDetails["aliases"] = [];
  const paths: CheckedPath[] = [];
  const check = async (value: string, label: string, directory?: boolean, allowSocket = false) => {
    const result = await checkedPath(value, label, directory, allowSocket);
    aliases.push({ original: value, canonical: result.path }); paths.push(result);
    return result;
  };
  const root = await check(config.root, "root", true);
  const tmp = await check(config.tmpDir, "tmpDir", true);
  const output = await check(config.outputDir, "outputDir", true);
  const hostWork = config.hostWorkRoot ? await check(config.hostWorkRoot, "hostWorkRoot", true) : null;
  const node = await check(input.nodePath, "nodePath", false);
  const entry = await check(input.entryPath, "entryPath", false);
  if (root.path === "/tmp" || tmp.path === "/tmp" || overlaps(root.path, tmp.path)) invalid("root 和私有临时目录不能重叠或使用整个 /tmp");
  if (hostWork) {
    if (platform !== "linux" || !managedHostLayout({ root: root.path, tmpDir: tmp.path, outputDir: output.path, hostWorkRoot: hostWork.path })) {
      invalid("结果目录不属于当前受管电脑任务工作环境");
    }
  } else if (!inside(tmp.path, output.path) || output.path === tmp.path) invalid("outputDir 必须位于私有临时目录内");
  if ([node, entry].some((p) => inside(root.path, p.path) || inside(tmp.path, p.path))) invalid("Node 和工具宿主入口不能位于可写工作区或临时目录内");
  const denyRead = await Promise.all(config.denyRead.map((p) => check(p, "denyRead", undefined, true)));
  const denyWrite = await Promise.all(config.denyWrite.map((p) => check(p, "denyWrite", undefined, true)));
  for (const item of [...denyRead, ...denyWrite]) {
    if (inside(item.path, root.path) || overlaps(item.path, tmp.path) || overlaps(item.path, output.path)) invalid("保护路径与工作、结果或私有临时目录冲突");
    if (["/proc", "/dev"].some((p) => overlaps(p, item.path))) invalid("保护路径与必要的系统挂载冲突");
  }
  if (denyRead.some((p) => inside(p.path, node.path) || inside(p.path, entry.path))) invalid("拒绝读取规则遮住了 Node 或工具宿主入口");
  const env: Record<string, string> = {};
  const seenNames = new Set<string>();
  for (const [key, value] of Object.entries(config.env)) {
    const upper = key.toUpperCase();
    if (!ENV_NAMES.has(upper) || seenNames.has(upper) || typeof value !== "string" || value.includes("\0")) invalid("环境变量不在白名单或格式无效");
    seenNames.add(upper);
    env[key] = value;
  }
  env.TMPDIR = tmp.path;
  if (platform === "win32") env.TEMP = env.TMP = tmp.path;
  let home: CheckedPath | undefined;
  if (platform === "linux" && env.HOME) {
    home = await check(env.HOME, "HOME", true);
    if (home.path === "/tmp") invalid("HOME 不能恢复整个主机 /tmp");
    env.HOME = home.path;
  }
  const normalized: ToolHostConfig = {
    ...config, root: root.path, tmpDir: tmp.path, outputDir: output.path, sandboxed: false,
    ...(hostWork ? { hostWorkRoot: hostWork.path } : {}),
    denyRead: denyRead.map((p) => p.path), denyWrite: denyWrite.map((p) => p.path), env: { ...env },
  };
  const normalizedInput = { ...input, nodePath: node.path, entryPath: entry.path, platform, firstExtraFd };
  const details: LaunchDetails = { config: normalized, input: normalizedInput, prefix: [], paths, aliases };
  const unconfined = (reason: string) => hostWork ? invalid(`电脑任务不能降级为无沙箱执行：${reason}`) : freezeLaunch({
    file: node.path, args: [entry.path], cwd: root.path, env, firstExtraFd, extraStdio: [], mode: "none",
    sandboxed: false, effectiveNetwork: true, requiresProbe: false, reason,
  }, details);
  if (platform !== "linux") return unconfined(`${platform} 没有系统沙箱，命令按档位逐条审批`);
  if (!input.bwrapPath) return unconfined("没有提供 bwrap，命令按无系统沙箱策略审批");
  let bwrap: CheckedPath;
  try {
    bwrap = await check(input.bwrapPath, "bwrapPath", false);
    await access(bwrap.path, constants.X_OK);
  } catch {
    return unconfined("bwrap 不存在或不可执行，命令按无系统沙箱策略审批");
  }
  await access(node.path, constants.X_OK).catch(() => invalid("Node 不可执行"));
  const prefix = [
    config.preset === "full_access" ? "--bind" : "--ro-bind", "/", "/",
    "--unshare-pid", "--unshare-ipc", "--new-session", "--die-with-parent", "--cap-drop", "ALL",
    ...(!config.network ? ["--unshare-net"] : []),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--clearenv",
  ];
  // 在私有 /tmp 之上恢复明确需要的源；父目录先挂，避免后挂父路径把限制盖回去。
  const restore = [root, node, entry, ...(hostWork ? [hostWork] : []), ...(home && inside("/tmp", home.path) ? [home] : [])];
  for (const item of [...new Map(restore.map((p) => [p.path, p])).values()].sort((a, b) => a.path.length - b.path.length)) prefix.push("--ro-bind", item.path, item.path);
  if (config.preset !== "read_only") prefix.push("--bind", root.path, root.path);
  prefix.push("--bind", tmp.path, tmp.path);
  if (hostWork) prefix.push("--bind", output.path, output.path);
  for (const item of denyWrite.filter((p) => !p.socket).sort((a, b) => a.path.length - b.path.length)) prefix.push("--ro-bind", item.path, item.path);
  const extraStdio: "pipe"[] = [];
  const masked: string[] = [];
  // Unix socket 的只读 bind 不能禁止向服务发送消息；写保护 socket 也完全遮盖。
  for (const item of [...denyRead, ...denyWrite.filter((p) => p.socket)].sort((a, b) => a.path.length - b.path.length)) {
    if (masked.some((parent) => inside(parent, item.path))) continue;
    if (item.directory) prefix.push("--perms", "000", "--tmpfs", item.path, "--remount-ro", item.path);
    else {
      const fd = extraStdio.length + firstExtraFd;
      extraStdio.push("pipe");
      prefix.push("--perms", "000", "--ro-bind-data", String(fd), item.path);
    }
    masked.push(item.path);
  }
  for (const [key, value] of Object.entries(env)) prefix.push("--setenv", key, value);
  prefix.push("--chdir", root.path, "--");
  details.prefix = prefix;
  details.input = { ...normalizedInput, bwrapPath: bwrap.path };
  return freezeLaunch({
    file: bwrap.path, args: [...prefix, node.path, entry.path], cwd: root.path, env, firstExtraFd, extraStdio,
    mode: "bwrap", sandboxed: false, effectiveNetwork: true, requiresProbe: true,
    reason: "bwrap 候选尚未实际探测，不能据此免除命令审批",
  }, details);
}

/** 实际 spawn 前必须再核对；计划不能跨目录替换或符号链接变化复用。 */
export async function revalidateSandboxLaunch(launch: SandboxLaunch): Promise<void> {
  const details = plans.get(launch);
  if (!details) return invalid("不是本模块生成的启动计划");
  try {
    for (const alias of details.aliases) if (await realpath(alias.original) !== alias.canonical) invalid("启动计划的路径解析已改变，必须重新构造并探测");
    for (const item of details.paths) if (identity(await lstat(item.path)) !== item.identity) invalid("启动计划的文件身份或权限已改变，必须重新构造并探测");
  } catch (error) {
    if (error instanceof ToolError) throw error;
    invalid("启动计划的路径已失效，必须重新构造并探测");
  }
}

async function spawnChecked(launch: SandboxLaunch, args: readonly string[], stdin: "pipe" | "ignore", detached: boolean): Promise<ChildProcess> {
  await revalidateSandboxLaunch(launch);
  const pad = launch.extraStdio.length > 0 ? Array<"ignore">(Math.max(0, launch.firstExtraFd - 3)).fill("ignore") : [];
  const child = spawn(launch.file, [...args], {
    cwd: launch.cwd, env: { ...launch.env }, stdio: [stdin, "pipe", "pipe", ...pad, ...launch.extraStdio], detached,
  });
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  // Node 的额外 "ignore" 描述符可能关闭后被内部复用；真实管道写端 EOF 才能稳定供 bwrap 读取空文件。
  for (let i = 0; i < launch.extraStdio.length; i++) {
    const stream = child.stdio[launch.firstExtraFd + i] as Writable;
    stream.on("error", () => {});
    stream.end();
  }
  return child;
}

/** 启动这份不可变计划；先重校验路径，再创建秘密遮盖 FD，stdin 完整保留给 JSON-RPC。 */
export function spawnSandboxLaunch(launch: SandboxLaunch, options: { detached?: boolean } = {}): Promise<ChildProcess> {
  return spawnChecked(launch, launch.args, "pipe", options.detached ?? false);
}

export type SandboxProbeResult = { ok: true; launch: SandboxLaunch } | { ok: false; reason: string };
const PROBE = String.raw`
const fs = require('node:fs'), net = require('node:net'), path = require('node:path');
const p = JSON.parse(process.argv[1]);
const write = file => { try { fs.writeFileSync(file,'probe',{flag:'wx'}); return true; } catch { return false; } };
const read = file => { try { fs.readFileSync(file); return true; } catch { return false; } };
const checks = {
 root: write(path.join(p.root,'created')) === p.writable, tmp: write(path.join(p.tmp,'created')),
 output: write(path.join(p.output,'created')), hostWork: !p.hostWork || !write(path.join(p.hostWork,'created')),
 protected: !write(path.join(p.protected,'created')), deniedFile: !read(p.secret),
 deniedDir: !read(path.join(p.secretDir,'secret')), privateTmp: !read(p.hidden),
 pidNamespace: fs.readlinkSync('/proc/self/ns/pid') !== p.pidNamespace,
};
const socket = net.connect({host:'127.0.0.1',port:p.port}); let finished = false;
function done(connected) { if (finished) return; finished = true; socket.destroy(); checks.network = connected === p.network; process.stdout.write(JSON.stringify(checks)); }
socket.once('connect',()=>done(true)); socket.once('error',()=>done(false)); socket.setTimeout(1000,()=>done(false));
`;
const LAYOUT_PROBE = String.raw`
const fs = require('node:fs'), net = require('node:net'), path = require('node:path');
const p = JSON.parse(process.argv[1]);
const inside = (parent, child) => { const rel = path.relative(parent, child); return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')); };
const mounts = fs.readFileSync('/proc/self/mountinfo','utf8').trim().split('\n').map(line => {
 const [left,right] = line.split(' - '), fields = left.split(' ');
 return { id:Number(fields[0]), target:fields[4].replace(/\\([0-7]{3})/g,(_,n)=>String.fromCharCode(parseInt(n,8))), options:fields[5].split(','), type:right.split(' ')[0] };
});
const mount = target => mounts.filter(m=>inside(m.target,target)).sort((a,b)=>b.target.length-a.target.length || b.id-a.id)[0];
fs.accessSync(p.entry,fs.constants.R_OK);
const checks = {
 cwd: process.cwd() === p.root, root: mount(p.root).options.includes(p.writable ? 'rw' : 'ro'),
 tmp: mount(p.tmp).options.includes('rw'), privateTmp: mount('/tmp').target === '/tmp' && mount('/tmp').type === 'tmpfs',
 output: mount(p.output).options.includes('rw'), hostWork: !p.hostWork || mount(p.hostWork).options.includes('ro'),
 protected: p.denyWrite.every(target=>mount(target).options.includes('ro')),
 denied: p.denyRead.filter((target,index,all)=>!all.some((other,j)=>j!==index && other!==target && inside(other,target))).every(target=>mounts.some(m=>m.target===target && m.options.includes('ro'))),
 pidNamespace: fs.readlinkSync('/proc/self/ns/pid') !== p.pidNamespace,
};
const socket = net.connect({host:'127.0.0.1',port:p.port}); let finished = false;
function done(connected) { if (finished) return; finished = true; socket.destroy(); checks.network = connected === p.network; process.stdout.write(JSON.stringify(checks)); }
socket.once('connect',()=>done(true)); socket.once('error',()=>done(false)); socket.setTimeout(1000,()=>done(false));
`;

async function runProbe(launch: SandboxLaunch, prefix: string[], node: string, script: string, params: object, timeoutMs: number): Promise<string> {
  const child = await spawnChecked(launch, [...prefix, node, "-e", script, JSON.stringify(params)], "ignore", true);
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "", overflow = false;
    const stop = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } };
    const timer = setTimeout(stop, timeoutMs);
    child.stdout?.on("data", (data: Buffer) => { stdout += data.toString("utf8"); if (stdout.length > 65536) { overflow = true; stop(); } });
    child.stderr?.on("data", (data: Buffer) => { stderr = (stderr + data.toString("utf8")).slice(-2000); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); if (code !== 0 || overflow) reject(new Error(stderr.trim() || "bwrap 探测超时或未正常完成")); else resolve(stdout); });
  });
}

/** 显式真实探测。临时夹具验证能力，原计划只读核对挂载拓扑；不读真实秘密、不写项目或主目录、不访问外网。 */
export async function probeSandboxLaunch(launch: SandboxLaunch, options: { timeoutMs?: number } = {}): Promise<SandboxProbeResult> {
  const info = plans.get(launch);
  if (!info || launch.mode !== "bwrap") return { ok: false, reason: launch.reason ?? "不是本模块生成的 bwrap 启动候选" };
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) invalid("探测超时必须为100～60000毫秒");
  await revalidateSandboxLaunch(launch);
  const dir = await mkdtemp(path.join(tmpdir(), "opendots-builtin-probe-"));
  const sockets = new Set<Socket>(); let connections = 0;
  const server = createServer((socket) => { connections++; sockets.add(socket); socket.once("close", () => sockets.delete(socket)); socket.end(); });
  try {
    const hostWork = info.config.hostWorkRoot ? path.join(dir, "host-work") : undefined;
    const env = hostWork ? path.join(hostWork, "000000000000", "env-1") : dir;
    const root = path.join(env, hostWork ? "work" : "root");
    const tmp = path.join(env, "tmp");
    const output = path.join(hostWork ? env : tmp, "output");
    const protectedDir = path.join(dir, "protected"), secretDir = path.join(dir, "secret-dir");
    const secret = path.join(dir, "secret"), hidden = path.join(dir, "hidden");
    await Promise.all([mkdir(root, { recursive: true }), mkdir(tmp, { recursive: true }), mkdir(output, { recursive: true }), mkdir(protectedDir), mkdir(secretDir)]);
    await Promise.all([writeFile(secret, "synthetic secret"), writeFile(path.join(secretDir, "secret"), "synthetic secret"), writeFile(hidden, "host tmp")]);
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const candidate = await buildSandboxLaunch({ ...info.config, root, tmpDir: tmp, outputDir: output, ...(hostWork ? { hostWorkRoot: hostWork } : {}), denyRead: [secret, secretDir], denyWrite: [protectedDir] }, info.input);
    if (candidate.mode !== "bwrap") return { ok: false, reason: "探测期间 bwrap 已不可用，必须重新构造计划" };
    const pidNamespace = await readlink("/proc/self/ns/pid"), port = (server.address() as AddressInfo).port;
    const text = await runProbe(candidate, plans.get(candidate)!.prefix, info.input.nodePath, PROBE, {
      root, tmp, output, hostWork, protected: protectedDir, secret, secretDir, hidden, writable: info.config.preset !== "read_only", network: info.config.network,
      pidNamespace, port,
    }, timeoutMs);
    const checks: unknown = JSON.parse(text);
    const names = ["root", "tmp", "output", "hostWork", "protected", "deniedFile", "deniedDir", "privateTmp", "pidNamespace", "network"];
    const observedWrites = (await stat(path.join(root, "created")).catch(() => null)) !== null;
    const protectedWrite = (await stat(path.join(protectedDir, "created")).catch(() => null)) !== null;
    if (checks === null || typeof checks !== "object" || names.some((name) => (checks as Record<string, unknown>)[name] !== true)
      || observedWrites !== (info.config.preset !== "read_only") || protectedWrite || (info.config.network ? connections === 0 : connections !== 0)) {
      return { ok: false, reason: "bwrap 的读写、秘密遮盖、私有临时目录、PID或联网探测没有全部通过" };
    }
    // 用原始 prefix 再核对一次，避免合成夹具通过掩盖真实路径的挂载覆盖错误；仅看 mountinfo 和入口可读性。
    const previousConnections = connections;
    const layout: unknown = JSON.parse(await runProbe(launch, info.prefix, info.input.nodePath, LAYOUT_PROBE, {
      root: info.config.root, tmp: info.config.tmpDir, output: info.config.outputDir, hostWork: info.config.hostWorkRoot, entry: info.input.entryPath,
      denyRead: info.config.denyRead, denyWrite: info.config.denyWrite,
      writable: info.config.preset !== "read_only", network: info.config.network, pidNamespace, port,
    }, timeoutMs));
    if (layout === null || typeof layout !== "object" || ["cwd", "root", "tmp", "output", "hostWork", "privateTmp", "protected", "denied", "pidNamespace", "network"].some((name) => (layout as Record<string, unknown>)[name] !== true)
      || (info.config.network ? connections <= previousConnections : connections !== previousConnections)) {
      return { ok: false, reason: "原始启动计划的挂载拓扑或联网策略没有通过探测" };
    }
    await revalidateSandboxLaunch(launch);
    return { ok: true, launch: freezeLaunch({ ...launch, args: [...launch.args], env: { ...launch.env }, extraStdio: [...launch.extraStdio], sandboxed: true, effectiveNetwork: info.config.network, requiresProbe: false, reason: null }, info) };
  } catch (error) {
    return { ok: false, reason: `bwrap 探测不可用：${error instanceof Error ? error.message : String(error)}` };
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}
