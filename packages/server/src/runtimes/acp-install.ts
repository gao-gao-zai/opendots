// SPDX-License-Identifier: GPL-3.0-or-later
// 安装 ACP 条目（m4-spec 4.7、4.8）。全都装到 <数据目录>/acp/<编号>/<版本>/：
// - 内置 dsh 和注册表的 npx：用附带的 npm 装，锁定版本，--ignore-scripts；macOS 上装完自己补 node-pty 的 spawn-helper 执行权限。
// - binary：下载，有 sha256 就校验，没有的要你在网页上确认过才装；解包后检查没有指到外面的链接。
// - uvx：本机有 uv 时用 uv tool install 装，UV_TOOL_DIR、UV_TOOL_BIN_DIR、UV_CACHE_DIR 都指到数据目录。
// 安装是你在网页上点按钮触发的一次下载，不调模型。命令由后台给的 spawnInstall 执行（环境变量由后台拼好，不带密钥）。
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { DSH_NPM_PACKAGE, DSH_TESTED_VERSION } from "@opendots/adapter-acp";
import { DEEPSEEK_HARNESS_RUNTIME_ID, type AgentRuntime, type RuntimeLaunch } from "@opendots/contracts";
import { detectLibc, fetchAcpRegistry, registryPlatformKeys, type AcpBinaryTarget, type AcpRegistryEntry, type FetchLike } from "./acp-registry.ts";

/** 内置 dsh 锁定的版本和包名（m4-spec 4.8）：用 @opendots/adapter-acp 的，检测和安装是同一个版本。 */
export const DSH_INSTALL_VERSION = DSH_TESTED_VERSION;
export const DSH_INSTALL_PACKAGE = DSH_NPM_PACKAGE;
/** 内置 dsh 在数据目录里的编号（<数据目录>/acp/deepseek-harness/<版本>/）。 */
export const DSH_INSTALL_ID = "deepseek-harness";

/** 跑一条安装命令（npm、uv、tar、unzip）。和后台接线里的同名类型一致。 */
export type SpawnInstall = (
  command: string,
  args: readonly string[],
  opts: { cwd: string; env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export interface AcpInstallDeps {
  dataDir: string;
  /** 附带的 npm（node 加 npm-cli.js，或者 PATH 里的 npm）。 */
  npm: { command: string; args: string[] };
  fetch: FetchLike;
  spawnInstall: SpawnInstall;
  log: (line: string) => void;
  /** 你在网页上确认了"没有校验和也装"（runtime.install 的 confirmNoChecksum）。 */
  confirmNoChecksum?: boolean;
  /** 测试用：假装是别的系统。默认取当前进程的。 */
  platform?: NodeJS.Platform;
  arch?: string;
  libc?: "glibc" | "musl" | null;
  /** uv 的命令，默认 PATH 里的 uv。 */
  uvCommand?: string;
}

export interface AcpInstallResult {
  ok: boolean;
  message: string;
  /** 安装决定的启动设置：入口换成装好的路径；注册表的条目还有这种发布方式的参数和环境变量。 */
  launch?: Partial<RuntimeLaunch>;
  /** 这个发布没有 sha256，要你在网页上确认一次再装（m4-spec 4.7）。 */
  needsChecksumConfirm?: boolean;
}

/** 预料之内的失败：消息原样给网页。 */
class InstallError extends Error {}

const MARKER = ".opendots-install.json";

/** 正在装的安装目录（<数据目录>/acp/<编号>/<版本>）：同一个位置一次只装一份，第二份直接拒绝，不会删掉别人装好的。 */
const installing = new Set<string>();

async function withInstallLock<T>(deps: AcpInstallDeps, id: string, version: string, fn: () => Promise<T>): Promise<T> {
  const key = join(deps.dataDir, "acp", id, version);
  if (installing.has(key)) throw new InstallError(`${id} ${version} 正在安装，等这次装完再试`);
  installing.add(key);
  try {
    await sweepLeftovers(deps, id, key);
    return await fn();
  } finally {
    installing.delete(key);
  }
}

const LEFTOVER = /^\.(staging|download|old)-[0-9a-f]+$/;

/**
 * 清掉这个编号上次没装完留下的暂存、下载目录（平台在安装中途没了，finally 没跑；npm 装的带依赖，可能很大）。
 * 暂存目录名里没有版本，所以只在本进程没有这个编号的别的版本正在装时清；平台崩了也就没有别的进程在用它们。
 * 版本号命名的正式目录不碰。
 */
async function sweepLeftovers(deps: AcpInstallDeps, id: string, key: string): Promise<void> {
  const root = join(deps.dataDir, "acp", segment(id, "编号"));
  for (const other of installing) if (other !== key && dirname(other) === root) return;
  const names = await readdir(root).catch(() => [] as string[]);
  for (const n of names) {
    if (!LEFTOVER.test(n)) continue;
    await rm(join(root, n), { recursive: true, force: true }).then(
      () => deps.log(`清掉上次没装完留下的 ${join(root, n)}`),
      () => {},
    );
  }
}

interface Marker {
  source: "npm" | "binary" | "uvx";
  /** 装的是什么：npm/uv 的包和版本，binary 的下载地址和校验和。对不上就重装。 */
  spec: string;
  /** 入口，相对安装目录。 */
  command: string;
}

const NPM_SPEC = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@[A-Za-z0-9][A-Za-z0-9._+-]*$/i;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const PY_SPEC = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[A-Za-z0-9._,-]+\])?(?:(?:==|@)([A-Za-z0-9][A-Za-z0-9._+!-]*))?$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function fail(message: string, extra: Partial<AcpInstallResult> = {}): AcpInstallResult {
  return { ok: false, message, ...extra };
}

/** 编号、版本当目录名用：只认字母数字和 . _ + -，不认 ..。 */
function segment(s: string, what: string): string {
  if (!SEGMENT.test(s) || s.includes("..")) throw new InstallError(`${what}"${s}"里有不能用作目录名的字符，没有安装`);
  return s;
}

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

/** 注册表给的相对路径（binary 的 cmd）：只能在安装目录里面。 */
function safeRelative(p: string): string {
  const n = posix.normalize(p.replaceAll("\\", "/"));
  if (n === "." || n === ".." || n.startsWith("../") || posix.isAbsolute(n) || /^[A-Za-z]:/.test(n)) {
    throw new InstallError(`注册表给的程序路径"${p}"不在安装目录里面，没有安装`);
  }
  return join(...n.split("/").filter((x) => x !== "" && x !== "."));
}

function tail(text: string, max = 2000): string {
  const t = text.trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

/** 跑一条命令；找不到程序、跑不起来都变成 InstallError。 */
async function run(deps: AcpInstallDeps, what: string, command: string, args: string[], opts: { cwd: string; env?: Record<string, string> }) {
  let r: Awaited<ReturnType<SpawnInstall>>;
  try {
    r = await deps.spawnInstall(command, args, opts);
  } catch (e) {
    const text = errorText(e);
    if (/ENOENT/.test(text)) throw new InstallError(`这台机器上找不到 ${command}，没法${what}`);
    throw new InstallError(`没能运行 ${command}（${what}）：${text}`);
  }
  const out = `${r.stdout}\n${r.stderr}`
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l !== "");
  for (const line of out.slice(-50)) deps.log(line);
  if (r.code !== 0) {
    if (r.code === null && /ENOENT/.test(r.stderr)) throw new InstallError(`这台机器上找不到 ${command}，没法${what}`);
    throw new InstallError(`${what}失败（退出码 ${r.code ?? "无"}）：${tail(r.stderr || r.stdout) || "没有输出"}`);
  }
  return r;
}

async function readMarker(dir: string, source: Marker["source"], spec: string): Promise<string | null> {
  try {
    const m = JSON.parse(await readFile(join(dir, MARKER), "utf8")) as Partial<Marker>;
    if (m.source !== source || m.spec !== spec || typeof m.command !== "string") return null;
    const cmd = join(dir, m.command);
    if (!isInside(dir, cmd) || !(await stat(cmd)).isFile()) return null;
    return cmd;
  } catch {
    return null;
  }
}

/** 装好的暂存目录换到正式位置。旧目录没有完整的标记（装了一半）就删掉；别的安装刚好抢先装好了就用它的。 */
async function commit(staging: string, dir: string, marker: Marker): Promise<string> {
  await writeFile(join(staging, MARKER), `${JSON.stringify(marker, null, 2)}\n`);
  await rm(dir, { recursive: true, force: true });
  try {
    await rename(staging, dir);
  } catch (e) {
    const other = await readMarker(dir, marker.source, marker.spec);
    if (other) return other;
    throw e;
  }
  return join(dir, marker.command);
}

function stagingDir(root: string, kind: string): string {
  return join(root, `.${kind}-${randomBytes(6).toString("hex")}`);
}

// ---------- npm（内置 dsh、注册表的 npx） ----------

/** 包名（去掉版本）。 */
function npmName(spec: string): string {
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}

/** 注册表的 npx 包：锁定版本；没写版本的用注册表条目的版本。只认普通的包名，不认网址、git、本地路径。 */
export function pinNpmSpec(pkg: string, version: string): string {
  const spec = NPM_NAME.test(pkg) ? `${pkg}@${version}` : pkg;
  if (!NPM_SPEC.test(spec)) throw new InstallError(`注册表给的 npm 包"${pkg}"不是"包名@版本"的样子，没有安装`);
  return spec;
}

/** 包的 package.json 里的入口：bin 是字符串就用它；是对象时优先和包名同名的，只有一个就用那一个。 */
async function npmEntry(pkgDir: string, name: string): Promise<string> {
  let pkg: { bin?: unknown };
  try {
    pkg = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8")) as { bin?: unknown };
  } catch (e) {
    throw new InstallError(`装完找不到 ${name} 的 package.json：${errorText(e)}`);
  }
  const short = name.split("/").at(-1)!;
  let rel: unknown = null;
  if (typeof pkg.bin === "string") rel = pkg.bin;
  else if (pkg.bin && typeof pkg.bin === "object") {
    const bins = pkg.bin as Record<string, unknown>;
    const keys = Object.keys(bins);
    rel = bins[short] ?? (keys.length === 1 ? bins[keys[0]!] : (keys.map((k) => bins[k]).find((v) => typeof v === "string") ?? null));
  }
  if (typeof rel !== "string" || rel === "") throw new InstallError(`${name} 的 package.json 里没有可执行的入口（bin）`);
  const entry = resolve(pkgDir, rel);
  if (!isInside(pkgDir, entry)) throw new InstallError(`${name} 的入口"${rel}"不在包里面`);
  try {
    if (!(await stat(entry)).isFile()) throw new Error("不是文件");
  } catch {
    throw new InstallError(`${name} 的入口"${rel}"不存在`);
  }
  return entry;
}

/** macOS：node-pty 靠安装脚本恢复 spawn-helper 的执行权限，我们不跑安装脚本，装完自己补上（m4-spec 4.7）。 */
async function fixSpawnHelpers(nodeModules: string, log: (l: string) => void): Promise<number> {
  let fixed = 0;
  const walk = async (d: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name === "spawn-helper" && p.includes(`${sep}node-pty${sep}`)) {
        await chmod(p, 0o755);
        fixed++;
        log(`补上执行权限：${relative(nodeModules, p)}`);
      }
    }
  };
  await walk(nodeModules);
  return fixed;
}

async function installNpm(deps: AcpInstallDeps, id: string, version: string, spec: string): Promise<{ command: string; message: string }> {
  const root = join(deps.dataDir, "acp", segment(id, "编号"));
  const dir = join(root, segment(version, "版本"));
  const done = await readMarker(dir, "npm", spec);
  if (done) return { command: done, message: `${spec} 已经装好了（${dir}）` };
  await mkdir(root, { recursive: true });
  const staging = stagingDir(root, "staging");
  await mkdir(staging);
  try {
    deps.log(`用 npm 安装 ${spec}（不跑安装脚本）`);
    await run(
      deps,
      `安装 ${spec}`,
      deps.npm.command,
      [...deps.npm.args, "install", "--prefix", staging, "--ignore-scripts", "--no-audit", "--no-fund", "--fetch-retries", "5", "--fetch-timeout", "600000", spec],
      { cwd: staging },
    );
    const name = npmName(spec);
    const entry = await npmEntry(join(staging, "node_modules", ...name.split("/")), name);
    if ((deps.platform ?? process.platform) === "darwin") await fixSpawnHelpers(join(staging, "node_modules"), deps.log);
    const command = await commit(staging, dir, { source: "npm", spec, command: relative(staging, entry) });
    return { command, message: `装好了 ${spec}（${dir}）` };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// ---------- binary ----------

type ArchiveKind = "tgz" | "tbz" | "txz" | "tar" | "zip" | "raw";

/** 按下载地址的路径部分认压缩格式；认不出的当成程序本身（有的发布直接给可执行文件）。 */
export function archiveKind(url: string): ArchiveKind {
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname).toLowerCase();
  } catch {
    path = url.toLowerCase();
  }
  if (path.endsWith(".tar.gz") || path.endsWith(".tgz")) return "tgz";
  if (path.endsWith(".tar.bz2") || path.endsWith(".tbz2") || path.endsWith(".tbz")) return "tbz";
  if (path.endsWith(".tar.xz") || path.endsWith(".txz")) return "txz";
  if (path.endsWith(".tar")) return "tar";
  if (path.endsWith(".zip")) return "zip";
  return "raw";
}

function extractCommand(kind: Exclude<ArchiveKind, "raw">, archive: string, into: string, platform: NodeJS.Platform): { command: string; args: string[] } {
  const flag = { tgz: "-xzf", tbz: "-xjf", txz: "-xJf", tar: "-xf", zip: "-xf" }[kind];
  // Windows 自带的 tar 是 bsdtar，也能解 zip；别的系统用 unzip。
  if (kind === "zip" && platform !== "win32") return { command: "unzip", args: ["-q", "-o", archive, "-d", into] };
  return { command: "tar", args: ["--no-same-owner", flag, archive, "-C", into] };
}

/** 解出来的东西里不能有指到安装目录外面的链接（绝对路径的也不行：换到正式目录以后会断）。 */
async function checkLinks(root: string): Promise<void> {
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) {
        const target = await readlink(p);
        if (isAbsolute(target) || !isInside(root, resolve(dirname(p), target))) {
          throw new InstallError(`压缩包里有指到外面的链接（${relative(root, p)} → ${target}），没有安装`);
        }
      } else if (e.isDirectory()) await walk(p);
    }
  };
  await walk(root);
}

/** 这台机器用哪个包（m4-spec 4.7）。 */
export function pickBinaryTarget(
  binary: Record<string, AcpBinaryTarget> | undefined,
  platform: string,
  arch: string,
  libc: "glibc" | "musl" | null,
): { key: string; target: AcpBinaryTarget } | null {
  if (!binary) return null;
  for (const key of registryPlatformKeys(platform, arch, libc)) {
    const target = binary[key];
    if (target) return { key, target };
  }
  return null;
}

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function installBinary(deps: AcpInstallDeps, id: string, version: string, target: AcpBinaryTarget): Promise<{ command: string; message: string }> {
  const platform = deps.platform ?? process.platform;
  const root = join(deps.dataDir, "acp", segment(id, "编号"));
  const dir = join(root, segment(version, "版本"));
  const spec = `${target.archive}#sha256=${target.sha256 ?? "none"}`;
  const cmdRel = safeRelative(target.cmd);
  const done = await readMarker(dir, "binary", spec);
  if (done) return { command: done, message: `${id} ${version} 已经装好了（${dir}）` };

  deps.log(`下载 ${target.archive}`);
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await deps.fetch(target.archive, { signal: AbortSignal.timeout(30 * 60_000) });
  } catch (e) {
    throw new InstallError(`下载失败：${errorText(e)}`);
  }
  if (!res.ok) throw new InstallError(`下载失败：HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  const actual = sha256(buf);
  if (target.sha256) {
    if (actual !== target.sha256) throw new InstallError(`下载的文件校验不对：应为 ${target.sha256}，实际是 ${actual}。没有安装`);
    deps.log("sha256 校验通过");
  } else {
    deps.log(`这个发布没有校验和，你确认过照装；下载的文件 sha256 是 ${actual}`);
  }

  await mkdir(root, { recursive: true });
  const staging = stagingDir(root, "staging");
  const download = stagingDir(root, "download");
  await mkdir(staging);
  await mkdir(download);
  try {
    const kind = archiveKind(target.archive);
    if (kind === "raw") {
      const p = join(staging, cmdRel);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, buf);
    } else {
      const archive = join(download, `archive.${kind}`);
      await writeFile(archive, buf);
      const x = extractCommand(kind, archive, staging, platform);
      await run(deps, "解开下载的压缩包", x.command, x.args, { cwd: download });
    }
    await checkLinks(staging);
    const entry = join(staging, cmdRel);
    const st = await lstat(entry).catch(() => null);
    if (!st?.isFile()) throw new InstallError(`解开以后找不到注册表说的程序"${target.cmd}"`);
    if (platform !== "win32") await chmod(entry, 0o755);
    const command = await commit(staging, dir, { source: "binary", spec, command: cmdRel });
    return { command, message: `装好了 ${id} ${version}（${dir}）` };
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(download, { recursive: true, force: true });
  }
}

// ---------- uvx ----------

/** 注册表的 uvx 包写成 uv 认的"名字==版本"；没写版本的用注册表条目的版本。只认普通的包名。 */
export function pinPySpec(pkg: string, version: string): { spec: string; name: string } {
  const m = PY_SPEC.exec(pkg);
  if (!m) throw new InstallError(`注册表给的 Python 包"${pkg}"不是"包名==版本"的样子，没有安装`);
  const name = m[1]!;
  const ver = m[3] ?? version;
  if (!/^[A-Za-z0-9][A-Za-z0-9._+!-]*$/.test(ver)) throw new InstallError(`Python 包的版本"${ver}"认不出来，没有安装`);
  return { spec: `${name}${m[2] ?? ""}==${ver}`, name };
}

async function installUv(deps: AcpInstallDeps, id: string, version: string, pkg: string): Promise<{ command: string; message: string }> {
  const platform = deps.platform ?? process.platform;
  const uv = deps.uvCommand ?? "uv";
  const { spec, name } = pinPySpec(pkg, version);
  const acpRoot = join(deps.dataDir, "acp");
  const dir = join(acpRoot, segment(id, "编号"), segment(version, "版本"));
  const done = await readMarker(dir, "uvx", spec);
  if (done) return { command: done, message: `${spec} 已经装好了（${dir}）` };

  try {
    await run(deps, "检查 uv", uv, ["--version"], { cwd: deps.dataDir });
  } catch {
    throw new InstallError("这台机器上没有 uv。请先装 uv（https://docs.astral.sh/uv/）再点安装，或者把这个条目改成你自己装好的本地命令");
  }
  // uv 的虚拟环境里写的是绝对路径，不能先装到暂存目录再改名：直接装到正式位置，标记最后写，失败就整个删掉。
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  try {
    const env = {
      UV_TOOL_DIR: join(dir, "tools"),
      UV_TOOL_BIN_DIR: join(dir, "bin"),
      UV_CACHE_DIR: join(acpRoot, ".uv-cache"),
      // 本机没有合适的 Python 时 uv 会下载一个，也放在数据目录里。
      UV_PYTHON_INSTALL_DIR: join(acpRoot, ".uv-python"),
      UV_PYTHON_BIN_DIR: join(acpRoot, ".uv-python", "bin"),
    };
    deps.log(`用 uv 安装 ${spec}`);
    await run(deps, `安装 ${spec}`, uv, ["tool", "install", spec], { cwd: dir, env });
    const bin = join(dir, "bin");
    const exe = platform === "win32" ? `${name}.exe` : name;
    let entry = join(bin, exe);
    if (!(await stat(entry).catch(() => null))) {
      const all = (await readdir(bin).catch(() => [] as string[])).filter((f) => !f.startsWith("."));
      if (all.length !== 1) throw new InstallError(`装完找不到程序 ${exe}${all.length ? `（装出来的是：${all.join("、")}）` : ""}`);
      entry = join(bin, all[0]!);
    }
    await writeFile(join(dir, MARKER), `${JSON.stringify({ source: "uvx", spec, command: relative(dir, entry) } satisfies Marker, null, 2)}\n`);
    return { command: entry, message: `装好了 ${spec}（${dir}）` };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}

// ---------- 入口 ----------

/** 注册表的环境变量做底，条目上已有的（你改过的）优先。 */
function mergeEnv(fromRegistry: Record<string, string>, current: Record<string, string> | undefined): Record<string, string> {
  return { ...fromRegistry, ...current };
}

/**
 * 安装一个 ACP 条目（m4-spec 4.7、4.8）。不抛异常：失败时 ok 为 false，message 写明原因（网页原样显示）。
 * 成功时 launch 是安装决定的那几项，后台合并进条目的启动设置。
 */
export async function installAcpRuntime(runtime: AgentRuntime, deps: AcpInstallDeps): Promise<AcpInstallResult> {
  if (runtime.kind !== "acp") return fail("只有 ACP 条目在这里安装");
  try {
    if (runtime.id === DEEPSEEK_HARNESS_RUNTIME_ID) {
      const r = await withInstallLock(deps, DSH_INSTALL_ID, DSH_INSTALL_VERSION, () =>
        installNpm(deps, DSH_INSTALL_ID, DSH_INSTALL_VERSION, `${DSH_INSTALL_PACKAGE}@${DSH_INSTALL_VERSION}`),
      );
      return { ok: true, message: r.message, launch: { command: r.command } };
    }
    const launch = runtime.launch;
    if (!launch?.registryId) return fail("这个条目是你填的本地命令，不经 OpenDots 安装");
    let entries: AcpRegistryEntry[];
    try {
      entries = await fetchAcpRegistry(deps.fetch);
    } catch (e) {
      return fail(errorText(e));
    }
    const entry = entries.find((e) => e.id === launch.registryId);
    if (!entry) return fail(`注册表里已经没有"${launch.registryId}"了，没法安装；可以把条目改成本地命令`);
    if (launch.registryVersion !== null && entry.version !== launch.registryVersion) {
      return fail(
        `注册表里的"${entry.id}"现在是 ${entry.version} 版，这个条目记的是 ${launch.registryVersion} 版。OpenDots 不自动升级：要装新版请重新从注册表添加`,
      );
    }
    const registry = { registryId: entry.id, registryVersion: entry.version };
    const d = entry.distribution;
    if (d.npx) {
      const spec = pinNpmSpec(d.npx.package, entry.version);
      const r = await withInstallLock(deps, entry.id, entry.version, () => installNpm(deps, entry.id, entry.version, spec));
      return { ok: true, message: r.message, launch: { command: r.command, args: d.npx.args, env: mergeEnv(d.npx.env, launch.env), ...registry } };
    }
    const platform = deps.platform ?? process.platform;
    const arch = deps.arch ?? process.arch;
    const picked = pickBinaryTarget(d.binary, platform, arch, deps.libc !== undefined ? deps.libc : detectLibc());
    if (picked) {
      const t = picked.target;
      if (t.sha256 === null && !deps.confirmNoChecksum) {
        return fail(`"${entry.name}"的发布包（${picked.key}）没有提供 sha256，没法校验下载的文件。确认要装的话，在网页上确认后再点安装`, {
          needsChecksumConfirm: true,
        });
      }
      const r = await withInstallLock(deps, entry.id, entry.version, () => installBinary(deps, entry.id, entry.version, t));
      return { ok: true, message: r.message, launch: { command: r.command, args: t.args, env: mergeEnv(t.env, launch.env), ...registry } };
    }
    if (d.uvx) {
      const pkg = d.uvx.package;
      const r = await withInstallLock(deps, entry.id, entry.version, () => installUv(deps, entry.id, entry.version, pkg));
      return { ok: true, message: r.message, launch: { command: r.command, args: d.uvx.args, env: mergeEnv(d.uvx.env, launch.env), ...registry } };
    }
    return fail(`注册表没有给这台机器（${platform}-${arch}）的"${entry.name}"发布包`);
  } catch (e) {
    if (e instanceof InstallError) return fail(e.message);
    return fail(`安装失败：${errorText(e)}`);
  }
}
