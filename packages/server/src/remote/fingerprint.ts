// SPDX-License-Identifier: GPL-3.0-or-later
// 拿主机指纹（m7-spec 2.2、14.2，X9 实测）：临时的 known_hosts + StrictHostKeyChecking=accept-new + PreferredAuthentications=none，
// 远端命令 exit。认证一定失败，但服务器的主机密钥已经写进临时文件。用户在网页上核对"指纹对得上"以后，
// 才按 HostKeyAlias（机器编号）写进 OpenDots 自己的 known_hosts（<数据目录>/remote/known_hosts），以后都 StrictHostKeyChecking=yes。
// 第 1 步拿不到时退回 ssh-keyscan（不认 ~/.ssh/config 里的跳板机，网页写明）。
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { classifySshFailure, fingerprintArgs, runShortSsh, sshEnv, sshSibling, StderrTail, type SshFailure, type SshSpawnOptions, type SshTarget } from "./ssh.ts";
import { spawnChild } from "../process/pgroup.ts";
import { waitExit } from "../process/backend.ts";

export const HOST_KEY_TYPES: ReadonlySet<string> = new Set([
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

export interface HostKey {
  type: string;
  /** 公钥 blob 的 base64（known_hosts 第三栏）。 */
  key: string;
  /** `SHA256:...`，和 `ssh-keygen -lf` 显示的一样。 */
  fingerprint: string;
}

/** 公钥 blob 的指纹：sha256 后 base64、去掉结尾的 =（OpenSSH 的写法）。 */
export function sha256Fingerprint(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** blob 开头的 string 就是密钥类型，要和声明的一致。 */
function blobType(blob: Buffer): string | null {
  if (blob.length < 4) return null;
  const n = blob.readUInt32BE(0);
  if (n === 0 || n > 64 || 4 + n > blob.length) return null;
  return blob.subarray(4, 4 + n).toString("latin1");
}

/** 一个密钥：类型认识、base64 严格、blob 里的类型对得上。不合格为 null。 */
export function parseHostKey(type: string, b64: string): HostKey | null {
  if (!HOST_KEY_TYPES.has(type)) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length > 16 * 1024) return null;
  const blob = Buffer.from(b64, "base64");
  if (blob.toString("base64") !== b64) return null;
  if (blobType(blob) !== type) return null;
  return { type, key: b64, fingerprint: sha256Fingerprint(blob) };
}

/**
 * known_hosts 里主机名一栏正好是 `host` 的行（不认 @cert-authority、@revoked、哈希过的名字、通配）。
 * 同一种密钥只留第一行。
 */
export function parseKnownHosts(text: string, host: string): HostKey[] {
  const out: HostKey[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l === "" || l.startsWith("#") || l.startsWith("@")) continue;
    const [names, type, key] = l.split(/\s+/);
    if (names === undefined || type === undefined || key === undefined) continue;
    if (!names.split(",").includes(host)) continue;
    const k = parseHostKey(type, key);
    if (k && !seen.has(k.type)) {
      seen.add(k.type);
      out.push(k);
    }
  }
  return out;
}

export interface FetchedHostKeys {
  keys: HostKey[];
  /** 从哪拿到的：ssh（14.2 第 1 步）或 ssh-keyscan（第 4 步的退路）。 */
  source: "ssh" | "keyscan";
  /** 一个都没拿到时的原因（按 ssh 的 stderr 判断）。 */
  failure: SshFailure | null;
  /** 打码后的 stderr 尾巴（给日志、网页显示原因）。 */
  stderr: string;
}

export interface FetchHostKeysOptions extends SshSpawnOptions {
  /** 放临时 known_hosts 的目录（数据目录里的临时目录）。 */
  tmpDir: string;
  timeoutMs?: number;
  /** 第 1 步拿不到时退回 ssh-keyscan。 */
  allowKeyscan?: boolean;
  redact?: (s: string) => string;
}

/** 14.2 第 1 步（拿不到、允许时第 4 步）。临时文件用完就删。 */
export async function fetchHostKeys(target: SshTarget, opts: FetchHostKeysOptions): Promise<FetchedHostKeys> {
  await mkdir(opts.tmpDir, { recursive: true });
  const dir = await mkdtemp(path.join(opts.tmpDir, "odr-fp-"));
  try {
    const file = path.join(dir, "known_hosts");
    await writeFile(file, "", { mode: 0o600 });
    const r = await runShortSsh(target.program, fingerprintArgs(target, file), "", {
      ...opts,
      timeoutMs: opts.timeoutMs ?? 40_000,
      maxStdout: 64 * 1024,
    });
    const keys = parseKnownHosts(await readFile(file, "utf8"), target.machineId);
    if (keys.length > 0 || !opts.allowKeyscan) {
      return { keys, source: "ssh", failure: keys.length > 0 ? null : r.timedOut ? "unreachable" : classifySshFailure(r.code, r.stderr), stderr: r.stderr };
    }
    return await keyscan(target, opts);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runPlain(program: string, args: string[], opts: SshSpawnOptions & { timeoutMs: number; redact?: (s: string) => string }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = await spawnChild(program, args, { env: sshEnv(opts.hostEnv, opts.platform), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const out: Buffer[] = [];
  let size = 0;
  const err = new StderrTail();
  child.stdout!.on("data", (c: Buffer) => {
    size += c.length;
    if (size <= 256 * 1024) out.push(c);
  });
  child.stderr!.on("data", (c: Buffer) => err.push(c));
  const t = setTimeout(() => child.kill(), opts.timeoutMs);
  try {
    const r = await waitExit(child);
    return { code: r.code, stdout: Buffer.concat(out).toString("utf8"), stderr: err.text(opts.redact) };
  } finally {
    clearTimeout(t);
  }
}

/** `ssh -G` 的输出里取 hostname、port（ssh 按用户的配置解析别名；OpenDots 自己不读 ~/.ssh）。 */
export function parseSshG(text: string): { hostname: string; port: number } | null {
  let hostname: string | null = null;
  let port: number | null = null;
  for (const l of text.split(/\r?\n/)) {
    const m = /^(\S+)\s+(.*)$/.exec(l.trim());
    if (!m) continue;
    if (m[1] === "hostname") hostname = m[2]!;
    if (m[1] === "port") port = Number(m[2]);
  }
  if (hostname === null || !/^[A-Za-z0-9._:-]{1,255}$/.test(hostname) || hostname.startsWith("-")) return null;
  if (port === null || !Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  return { hostname, port };
}

/** 14.2 第 4 步：`ssh -G` 解析出主机名和端口，`ssh-keyscan` 拿密钥，主机名一栏换成机器编号。 */
async function keyscan(target: SshTarget, opts: FetchHostKeysOptions): Promise<FetchedHostKeys> {
  const timeoutMs = opts.timeoutMs ?? 40_000;
  const g = await runPlain(target.program, ["-G", ...(target.port === null ? [] : ["-p", String(target.port)]), "--", target.alias], { ...opts, timeoutMs });
  const hp = g.code === 0 ? parseSshG(g.stdout) : null;
  if (!hp) return { keys: [], source: "keyscan", failure: "other", stderr: g.stderr };
  const scan = sshSibling(target.program, "ssh-keyscan", target.platform);
  const r = await runPlain(scan, ["-T", "10", "-p", String(hp.port), "--", hp.hostname], { ...opts, timeoutMs });
  const keys: HostKey[] = [];
  const seen = new Set<string>();
  for (const raw of r.stdout.split(/\r?\n/)) {
    const l = raw.trim();
    if (l === "" || l.startsWith("#")) continue;
    const [, type, key] = l.split(/\s+/);
    if (type === undefined || key === undefined) continue;
    const k = parseHostKey(type, key);
    if (k && !seen.has(k.type)) {
      seen.add(k.type);
      keys.push(k);
    }
  }
  return { keys, source: "keyscan", failure: keys.length > 0 ? null : "unreachable", stderr: r.stderr };
}

// ---------- OpenDots 自己的 known_hosts ----------

/** 同一个文件的读改写排队，免得两次确认互相覆盖。 */
const queues = new Map<string, Promise<unknown>>();
function serialized<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(file) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(file, next);
  // finally 会生成另一个拒绝的 Promise。清理两条路径，仍把原错误交给调用者。
  const release = () => {
    if (queues.get(file) === next) queues.delete(file);
  };
  void next.then(release, release);
  return next;
}

async function readOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

/** 把一台机器的行换成 `lines`（空数组就是删掉），其他行原样留着。写临时文件再改名，权限 0600。 */
async function rewrite(file: string, machineId: string, lines: string[]): Promise<void> {
  const old = await readOrEmpty(file);
  const kept = old.split(/\r?\n/).filter((l) => {
    if (l.trim() === "") return false;
    const names = l.trim().split(/\s+/)[0] ?? "";
    return !(names.split(",").includes(machineId) && !l.trim().startsWith("#") && !l.trim().startsWith("@"));
  });
  const body = [...kept, ...lines].join("\n");
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, body === "" ? "" : `${body}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

function assertMachineId(id: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error(`机器编号不合格：${JSON.stringify(id)}`);
}

/** 用户点了"指纹对得上"：按机器编号写进正式的 known_hosts（14.2 第 3 步），换掉这台机器原来的行。 */
export async function confirmHostKeys(knownHostsPath: string, machineId: string, keys: readonly HostKey[]): Promise<void> {
  assertMachineId(machineId);
  if (keys.length === 0) throw new Error("没有要确认的主机密钥");
  const lines = keys.map((k) => {
    const ok = parseHostKey(k.type, k.key);
    if (!ok || ok.fingerprint !== k.fingerprint) throw new Error("主机密钥不合格");
    return `${machineId} ${k.type} ${k.key}`;
  });
  return serialized(knownHostsPath, () => rewrite(knownHostsPath, machineId, lines));
}

/** 删机器时去掉它的行。 */
export async function removeHostKeys(knownHostsPath: string, machineId: string): Promise<void> {
  assertMachineId(machineId);
  return serialized(knownHostsPath, () => rewrite(knownHostsPath, machineId, []));
}

/** 正式 known_hosts 里这台机器已确认的密钥（"主机指纹变了"时给新旧对比）。 */
export async function readHostKeys(knownHostsPath: string, machineId: string): Promise<HostKey[]> {
  assertMachineId(machineId);
  return parseKnownHosts(await readOrEmpty(knownHostsPath), machineId);
}

/**
 * 新拿到的和已确认的对不对得上：至少有一种密钥完全一样，并且同类型的没有一个不一样
 * （服务器多了一种新类型的密钥不算变了；同一种类型换了公钥就是变了）。
 */
export function sameHostKeys(confirmed: readonly HostKey[], fetched: readonly HostKey[]): boolean {
  const sameTypeDiffers = fetched.some((f) => confirmed.some((c) => c.type === f.type && c.key !== f.key));
  const anyMatch = fetched.some((f) => confirmed.some((c) => c.type === f.type && c.key === f.key));
  return anyMatch && !sameTypeDiffers;
}
