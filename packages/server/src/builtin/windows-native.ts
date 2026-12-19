// SPDX-License-Identifier: GPL-3.0-or-later
// The native helper is exclusive to builtin. External runtimes never pass through it.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveLayout } from "../runtime/layout.ts";
import { ODSANDBOX_SOURCE, ODSANDBOX_VERSION } from "./windows-native-source.ts";

export { ODSANDBOX_SOURCE, ODSANDBOX_VERSION } from "./windows-native-source.ts";
export { probeWindowsSandbox } from "./windows-native-probe.ts";
export const ODSANDBOX_CSC_FLAGS: readonly string[] = [
  "/nologo", "/noconfig", "/langversion:5", "/target:exe", "/platform:anycpu", "/optimize+", "/codepage:65001", "/utf8output", "/r:System.dll", "/r:System.Core.dll", "/r:System.Web.Extensions.dll",
];
export const WINDOWS_MXC_SDK_VERSION = "1.2.0";
const POLICY_ENV = new Set(["PATH", "HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "PSMODULEPATH", "GIT_EXEC_PATH", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_TERMINAL_PROMPT"]);
export interface WindowsSandboxLimits { memoryMiB: number; maxProcesses: number; cpuPercent: number; timeoutMs: number }
export const WINDOWS_SANDBOX_LIMITS: Readonly<WindowsSandboxLimits> = Object.freeze({ memoryMiB: 1024, maxProcesses: 32, cpuPercent: 50, timeoutMs: 600_000 });
export interface WindowsSandboxPolicyInput {
  /** Trusted control directory, outside every directory granted to the workload. */
  controlDir: string;
  sandboxRoot: string;
  workspace: string;
  tmpDir: string;
  runtimeDir: string;
  executable: string;
  brokerPath: string;
  sdkEntry: string;
  sdkManifestPath: string;
  sourceRoot: string;
  denyRead?: readonly string[];
  denyWrite?: readonly string[];
  /** Filled from the verified fixed SDK manifest by writeWindowsSandboxPolicy. */
  trustedFiles?: Readonly<Record<string, string>>;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  readOnly: boolean;
  network: boolean;
  /** Paths relative to runtimeDir, backslash separated; all executable inputs are hash-bound. */
  runtimeFiles: Readonly<Record<string, string>>;
  limits?: Partial<WindowsSandboxLimits>;
}
export interface WindowsSandboxPolicy {
  version: 2;
  sdkVersion: "1.2.0";
  profileName: string;
  sandboxRoot: string;
  workspace: string;
  tmpDir: string;
  runtimeDir: string;
  executable: string;
  brokerPath: string;
  sdkEntry: string;
  sdkManifestPath: string;
  sourceRoot: string;
  denyRead: string[];
  denyWrite: string[];
  trustedFiles: Record<string, string>;
  args: string[];
  env: Record<string, string>;
  readOnly: boolean;
  network: false;
  runtimeFiles: Record<string, string>;
  limits: WindowsSandboxLimits;
}
export interface WrittenWindowsSandboxPolicy {
  readonly policyPath: string;
  readonly policyHash: string;
  readonly profileName: string;
  readonly policy: Readonly<WindowsSandboxPolicy>;
}
export interface StagedWindowsRuntime {
  nodePath: string;
  entryPath: string;
  odjobPath?: string;
  gitPath?: string;
  runtimeFiles: Record<string, string>;
  env: Record<string, string>;
}

/** Copies trusted binaries into the disposable runtime; never grants ACL on installed tools. */
export async function stageWindowsRuntime(input: {
  runtimeDir: string;
  nodePath: string;
  entryPath: string;
  odjobPath?: string;
  hostEnv?: NodeJS.ProcessEnv;
  gitPath?: string;
  stageGit?: boolean;
}): Promise<StagedWindowsRuntime> {
  if (process.platform !== "win32") throw new Error("Windows 运行时暂存只能在 Windows 上执行");
  localPath(input.runtimeDir, "runtimeDir");
  const directory = await lstat(input.runtimeDir);
  if (!directory.isDirectory() || directory.isSymbolicLink() || (await readdir(input.runtimeDir)).length !== 0) throw new Error("Windows 沙箱运行时目录必须是新的真实空目录");
  const runtimeFiles: Record<string, string> = {};
  let totalBytes = 0;
  const copy = async (source: string, relative: string): Promise<string> => {
    localPath(source, "runtimeSource");
    for (let parent = path.dirname(source); parent !== path.dirname(parent); parent = path.dirname(parent)) {
      const info = await lstat(parent);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("工具链源路径不能穿过链接目录");
    }
    const info = await lstat(source);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256 * 1024 * 1024) throw new Error("工具链源文件不是允许的普通文件");
    const bytes = await readFile(source);
    totalBytes += bytes.length;
    if (totalBytes > 512 * 1024 * 1024) throw new Error("暂存工具链超过 512 MiB 上限");
    const target = path.join(input.runtimeDir, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    runtimeFiles[relative] = createHash("sha256").update(bytes).digest("hex");
    return target;
  };
  const nodePath = await copy(input.nodePath, "node.exe");
  const entryPath = await copy(input.entryPath, "builtin-toolhost.mjs");
  const odjobPath = input.odjobPath ? await copy(input.odjobPath, "odjob.exe") : undefined;
  const host = input.hostEnv ?? process.env;
  const systemRoot = Object.entries(host).find(([key]) => key.toUpperCase() === "SYSTEMROOT")?.[1] ?? "C:\\Windows";
  localPath(path.win32.join(systemRoot, "System32"), "SystemRoot");
  const pathValue = Object.entries(host).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const candidates = input.stageGit === false ? [] : input.gitPath ? [input.gitPath] : pathValue.split(";").filter(Boolean).flatMap(dir => [
    path.win32.join(dir, "git.exe"), ...["mingw64", "ucrt64"].map(arch => path.win32.join(dir, "..", arch, "bin", "git.exe")),
  ]);
  let gitSource: string | undefined;
  for (const candidate of candidates) {
    try {
      const normalized = path.win32.normalize(candidate);
      const parent = path.win32.dirname(normalized);
      // cmd/git.exe is a host-install trampoline; only the self-contained mingw binary is staged.
      if (!/\\(?:mingw64|ucrt64)\\bin$/i.test(parent)) continue;
      const info = await lstat(normalized);
      if (info.isFile() && !info.isSymbolicLink()) { gitSource = normalized; break; }
    } catch { /* next trusted installed candidate */ }
  }
  let gitPath: string | undefined;
  if (gitSource) {
    gitPath = await copy(gitSource, path.join("git", "git.exe"));
    for (const name of await readdir(path.dirname(gitSource))) {
      if (/^[a-z0-9_.+-]+\.dll$/i.test(name)) await copy(path.join(path.dirname(gitSource), name), path.join("git", name));
    }
  }
  const gitCore = path.join(input.runtimeDir, "git-core"); await mkdir(gitCore, { recursive: true });
  const env: Record<string, string> = {
    SYSTEMROOT: systemRoot, WINDIR: systemRoot, SYSTEMDRIVE: path.win32.parse(systemRoot).root.slice(0, 2),
    PATH: [input.runtimeDir, ...(gitPath ? [path.dirname(gitPath)] : []), path.win32.join(systemRoot, "System32"), path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0")].join(";"),
    COMSPEC: path.win32.join(systemRoot, "System32", "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD", PSMODULEPATH: "",
    GIT_EXEC_PATH: gitCore, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  };
  return { nodePath, entryPath, ...(odjobPath ? { odjobPath } : {}), ...(gitPath ? { gitPath } : {}), runtimeFiles, env };
}
export type WindowsSandboxHandshake =
  | { kind: "ready"; policyHash: string; pid: number; profileName: string; version: number }
  | { kind: "cleaned"; policyHash: string }
  | { kind: "timeout"; policyHash: string }
  | { kind: "error"; reason: string };

export function parseWindowsSandboxHandshake(line: string): WindowsSandboxHandshake | null {
  const ready = /^ODSANDBOX1 ready ([a-f0-9]{64}) ([1-9]\d*) (opendots-builtin-[a-f0-9]{32}) (\d+)$/.exec(line);
  if (ready) {
    const pid = Number(ready[2]); const version = Number(ready[4]);
    if (!Number.isSafeInteger(pid) || pid > 0xffffffff || version !== ODSANDBOX_VERSION) return null;
    return { kind: "ready", policyHash: ready[1]!, pid, profileName: ready[3]!, version };
  }
  const final = /^ODSANDBOX1 (cleaned|timeout) ([a-f0-9]{64})$/.exec(line);
  if (final) return { kind: final[1] as "cleaned" | "timeout", policyHash: final[2]! };
  const error = /^ODSANDBOX1 error ([^\r\n]+)$/.exec(line);
  return error ? { kind: "error", reason: error[1]! } : null;
}

function localPath(value: string, field: string): string {
  if (!/^[a-z]:\\/i.test(value) || value.includes("/") || value.slice(2).includes(":") || value.includes("\0")) throw new Error(`${field} 必须是本地绝对路径`);
  const components = value.slice(3).split("\\");
  if (components.some(x => !x || x === "." || x === ".." || /[. ]$/.test(x) || /[<>"|?*\x00-\x1f]/.test(x))) throw new Error(`${field} 含歧义路径`); // eslint-disable-line no-control-regex
  return path.win32.normalize(value);
}
function inside(root: string, target: string): boolean {
  return target.toLowerCase().startsWith(`${root.toLowerCase()}\\`);
}
function bounded(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label} 超出沙箱限制`);
  return value;
}

export async function resolveWindowsMxcFiles(input: { appDir?: string | null; brokerPath?: string; sdkEntry?: string; sdkManifestPath?: string } = {}): Promise<{ brokerPath: string; sdkEntry: string; sdkManifestPath: string }> {
  const layout = !input.appDir && (!input.brokerPath || !input.sdkEntry || !input.sdkManifestPath) ? resolveLayout() : undefined;
  const broker = input.brokerPath ?? (input.appDir ? path.join(input.appDir, "windows-mxc-broker.mjs") : layout?.builtinSandboxBroker);
  const sdk = input.sdkEntry ?? (input.appDir ? path.join(input.appDir, "windows-mxc-sdk", "node_modules", "@microsoft", "mxc-sdk", "dist", "v1", "index.js") : layout?.builtinSandboxSdk);
  const manifest = input.sdkManifestPath ?? (input.appDir ? path.join(input.appDir, "windows-mxc-sdk", "manifest.json") : layout?.builtinSandboxSdkManifest);
  try {
    if (!broker || !sdk || !manifest) throw new Error("missing Windows MXC layout");
    const [brokerPath, sdkEntry, sdkManifestPath] = await Promise.all([realpath(broker), realpath(sdk), realpath(manifest)]);
    for (const file of [brokerPath, sdkEntry, sdkManifestPath]) localPath(file, "MXC file");
    return { brokerPath, sdkEntry, sdkManifestPath };
  } catch { throw new Error("Windows MXC 缺少可信 broker 或固定 SDK 闭包，请重新构建或修复安装"); }
}

export async function verifiedWindowsMxcFiles(input: Pick<WindowsSandboxPolicyInput, "brokerPath" | "sdkEntry" | "sdkManifestPath">): Promise<Record<string, string>> {
  const manifestPath = localPath(input.sdkManifestPath, "sdkManifestPath");
  const bytes = await readFile(manifestPath);
  if (bytes.length > 4 * 1024 * 1024) throw new Error("Windows MXC SDK 清单超过上限");
  const manifest = JSON.parse(bytes.toString("utf8")) as { version?: unknown; sdkVersion?: unknown; root?: unknown; files?: unknown };
  if (manifest.version !== 1 || manifest.sdkVersion !== WINDOWS_MXC_SDK_VERSION || typeof manifest.root !== "string" || !manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) throw new Error("Windows MXC SDK 闭包清单格式或版本不符");
  const root = manifest.root === "." ? path.dirname(manifestPath) : localPath(manifest.root, "SDK root");
  const entries = Object.entries(manifest.files);
  if (!entries.length || entries.length > 20_000) throw new Error("Windows MXC SDK 闭包文件数超限");
  const files: Record<string, string> = {};
  let total = 0;
  for (const [relative, digest] of entries) {
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || !relative || path.win32.isAbsolute(relative) || relative.includes(":")) throw new Error("Windows MXC SDK 闭包路径或摘要无效");
    const parts = relative.replaceAll("/", "\\").split("\\");
    if (parts.some(part => !part || part === "." || part === "..")) throw new Error("Windows MXC SDK 闭包路径越界");
    const absolute = localPath(path.win32.join(root, ...parts), "SDK closure file");
    if (!inside(root, absolute) || Object.keys(files).some(file => file.toLowerCase() === absolute.toLowerCase())) throw new Error("Windows MXC SDK 闭包路径重复或越界");
    const info = await lstat(absolute);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256 * 1024 * 1024) throw new Error("Windows MXC SDK 闭包包含链接或特殊文件");
    total += info.size;
    if (total > 768 * 1024 * 1024) throw new Error("Windows MXC SDK 闭包字节数超限");
    const actual = createHash("sha256").update(await readFile(absolute)).digest("hex");
    if (actual !== digest) throw new Error("Windows MXC SDK 闭包内容已变化");
    files[absolute] = digest;
  }
  if (!Object.keys(files).some(file => file.toLowerCase() === input.sdkEntry.toLowerCase())) throw new Error("Windows MXC SDK 入口未绑定闭包清单");
  const sdkPackage = path.win32.resolve(path.win32.dirname(input.sdkEntry), "..", "..", "package.json");
  if (!files[sdkPackage] || JSON.parse(await readFile(sdkPackage, "utf8")).version !== WINDOWS_MXC_SDK_VERSION) throw new Error("Windows MXC SDK 必须使用固定可信版本");
  const brokerPath = localPath(input.brokerPath, "brokerPath");
  const broker = await lstat(brokerPath);
  if (!broker.isFile() || broker.isSymbolicLink() || broker.size > 16 * 1024 * 1024) throw new Error("Windows MXC broker 文件无效");
  files[brokerPath] = createHash("sha256").update(await readFile(brokerPath)).digest("hex");
  files[manifestPath] = createHash("sha256").update(bytes).digest("hex");
  return files;
}

/** PSEC rejects nonexistent resources. Protect their nearest existing parent instead. */
export async function resolveWindowsMxcDeniedPaths(values: readonly string[]): Promise<string[]> {
  const existing = new Map<string, string>();
  for (const raw of values) {
    let candidate = localPath(raw, "protectedPath");
    for (;;) {
      try {
        const info = await lstat(candidate);
        if (info.isSymbolicLink() || !info.isFile() && !info.isDirectory()) throw new Error("Windows MXC 保护路径含链接或特殊文件");
        existing.set(candidate.toLowerCase(), candidate);
        break;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
        const parent = path.win32.dirname(candidate);
        if (parent.length <= 3 || parent === candidate) throw new Error("Windows MXC 无法为不存在的保护路径绑定可信父目录");
        candidate = parent;
      }
    }
  }
  const ordered = [...existing.values()].sort((a, b) => a.length - b.length);
  const result: string[] = [];
  for (const value of ordered) if (!result.some(parent => parent.toLowerCase() === value.toLowerCase() || inside(parent, value))) result.push(value);
  return result;
}
/** Pure validation; no policy field or environment value is provided by model tool arguments. */
export function buildWindowsSandboxPolicy(input: WindowsSandboxPolicyInput, nonce = randomBytes(16).toString("hex")): WindowsSandboxPolicy {
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw new Error("沙箱身份随机值无效");
  if (input.network !== false) throw new Error("Windows 内置沙箱暂不支持联网，拒绝降级执行");
  if (typeof input.readOnly !== "boolean") throw new Error("readOnly 必须是布尔值");
  const sandboxRoot = localPath(input.sandboxRoot, "sandboxRoot");
  const workspace = localPath(input.workspace, "workspace"); const tmpDir = localPath(input.tmpDir, "tmpDir");
  const runtimeDir = localPath(input.runtimeDir, "runtimeDir"); const executable = localPath(input.executable, "executable");
  const controlDir = localPath(input.controlDir, "controlDir");
  const brokerPath = localPath(input.brokerPath, "brokerPath"), sdkEntry = localPath(input.sdkEntry, "sdkEntry"), sdkManifestPath = localPath(input.sdkManifestPath, "sdkManifestPath"), sourceRoot = localPath(input.sourceRoot, "sourceRoot");
  for (const [name, value] of Object.entries({ workspace, tmp: tmpDir, runtime: runtimeDir })) {
    if (value.toLowerCase() !== path.win32.join(sandboxRoot, name).toLowerCase()) throw new Error("沙箱只能授权标准私有工作目录");
  }
  if (inside(sandboxRoot, controlDir) || controlDir.toLowerCase() === sandboxRoot.toLowerCase()) throw new Error("控制策略目录不能位于沙箱授权目录内");
  if (!inside(runtimeDir, executable)) throw new Error("工具宿主可执行文件必须位于私有运行时内");
  for (const trusted of [brokerPath, sdkEntry, sdkManifestPath]) if (inside(sandboxRoot, trusted) || trusted.toLowerCase() === sandboxRoot.toLowerCase()) throw new Error("可信 broker 与 SDK 必须位于工作副本外");
  if (inside(sourceRoot, sandboxRoot) || inside(sandboxRoot, sourceRoot) || sourceRoot.toLowerCase() === sandboxRoot.toLowerCase()) throw new Error("原工作区与沙箱树不能重叠");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.env)) {
    if (!POLICY_ENV.has(key) || typeof value !== "string" || value.includes("\0")) throw new Error(`沙箱环境变量 ${key} 不在白名单或无效`);
    env[key] = value;
  }
  for (const key of ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR", "LOCALAPPDATA", "APPDATA"]) env[key] = tmpDir;
  env.SYSTEMDRIVE = path.win32.parse(env.SYSTEMROOT ?? "C:\\Windows").root.slice(0, 2);
  const normalizeDeny = (values: readonly string[]) => [...new Map(values.map(value => { const checked = localPath(value, "protectedPath"); return [checked.toLowerCase(), checked] as const; })).values()];
  const denyRead = normalizeDeny([sourceRoot, controlDir, brokerPath, sdkManifestPath, path.win32.dirname(path.win32.dirname(path.win32.dirname(sdkEntry))), ...(input.denyRead ?? [])]);
  const denyWrite = normalizeDeny(input.denyWrite ?? []);
  if (denyRead.length > 2048 || denyWrite.length > 2048) throw new Error("Windows 沙箱保护清单超过上限");
  const trustedFiles: Record<string, string> = {};
  for (const [file, hash] of Object.entries(input.trustedFiles ?? {})) {
    const absolute = localPath(file, "trustedFile");
    if (inside(sandboxRoot, absolute) || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("可信 SDK 文件清单无效");
    trustedFiles[absolute] = hash;
  }
  if (Object.keys(trustedFiles).length > 20_000) throw new Error("可信 SDK 文件清单超过上限");
  const runtimeFiles: Record<string, string> = {};
  for (const [relative, hash] of Object.entries(input.runtimeFiles)) {
    if (!relative || path.win32.isAbsolute(relative) || relative.includes(":") || relative.includes("/") || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("运行时清单格式无效");
    const full = localPath(path.win32.join(runtimeDir, relative), "runtimeFiles");
    if (!inside(runtimeDir, full) || relative.split("\\").some(x => x === ".." || x === ".")) throw new Error("运行时清单路径越界");
    runtimeFiles[relative] = hash;
  }
  const executableRelative = path.win32.relative(runtimeDir, executable);
  if (!Object.keys(runtimeFiles).some(x => x.toLowerCase() === executableRelative.toLowerCase()) || Object.keys(runtimeFiles).length > 20_000) throw new Error("运行时清单未绑定可执行文件");
  if (!Array.isArray(input.args) || input.args.length > 128 || input.args.some(x => typeof x !== "string" || x.includes("\0"))) throw new Error("沙箱参数无效");
  const limits = { ...WINDOWS_SANDBOX_LIMITS, ...input.limits };
  bounded(limits.memoryMiB, 64, 2048, "内存"); bounded(limits.maxProcesses, 1, 64, "进程数"); bounded(limits.cpuPercent, 1, 100, "CPU"); bounded(limits.timeoutMs, 1000, 600_000, "超时");
  return { version: 2, sdkVersion: WINDOWS_MXC_SDK_VERSION, profileName: `opendots-builtin-${nonce}`, sandboxRoot, workspace, tmpDir, runtimeDir, executable, brokerPath, sdkEntry, sdkManifestPath, sourceRoot, denyRead, denyWrite, trustedFiles, args: [...input.args], env, readOnly: input.readOnly, network: false, runtimeFiles, limits };
}

export async function writeWindowsSandboxPolicy(input: WindowsSandboxPolicyInput): Promise<WrittenWindowsSandboxPolicy> {
  const trustedFiles = await verifiedWindowsMxcFiles(input);
  const manifest = JSON.parse(await readFile(input.sdkManifestPath, "utf8")) as { root: string };
  const sdkRoot = manifest.root === "." ? path.dirname(input.sdkManifestPath) : localPath(manifest.root, "SDK root");
  const candidate = buildWindowsSandboxPolicy({ ...input, denyRead: [sdkRoot, ...(input.denyRead ?? [])], trustedFiles });
  // Keep the effective resource list in the hash-bound policy; a vanished protected
  // file must not silently disappear from the native boundary.
  const policy = { ...candidate, denyRead: await resolveWindowsMxcDeniedPaths(candidate.denyRead), denyWrite: await resolveWindowsMxcDeniedPaths(candidate.denyWrite) };
  const info = await lstat(input.controlDir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Windows 沙箱控制目录必须是可信真实目录");
  const contents = `${JSON.stringify(policy)}\n`;
  const policyHash = createHash("sha256").update(contents).digest("hex");
  const policyPath = path.join(input.controlDir, `${policy.profileName}.json`);
  await writeFile(policyPath, contents, { flag: "wx", mode: 0o600 });
  return Object.freeze({ policyPath, policyHash, profileName: policy.profileName, policy: Object.freeze(policy) });
}

export function windowsSandboxArgv(helper: string, policy: Pick<WrittenWindowsSandboxPolicy, "policyPath" | "policyHash">): [string, ...string[]] {
  localPath(helper, "helper"); localPath(policy.policyPath, "policyPath");
  if (!/^[a-f0-9]{64}$/.test(policy.policyHash)) throw new Error("沙箱策略指纹无效");
  return [helper, "run", policy.policyPath, policy.policyHash];
}

function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => execFile(file, args, { cwd, env, windowsHide: true, timeout: 180_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
    resolve({ code: error ? typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : null : 0, output: (stderr || stdout).trim().slice(0, 2000) });
  }));
}
export function createWindowsSandboxProvider(opts: { dataDir: string; helperPath?: string; hostEnv?: NodeJS.ProcessEnv }): () => Promise<string> {
  let cached: Promise<string> | null = null;
  const build = async (): Promise<string> => {
    if (opts.helperPath) { await access(opts.helperPath); return opts.helperPath; }
    if (process.platform !== "win32") throw new Error("Windows 原生沙箱只能在 Windows 上编译");
    const sourceHash = createHash("sha256").update(ODSANDBOX_SOURCE).digest("hex").slice(0, 16);
    const directory = path.join(opts.dataDir, "bin"); await mkdir(directory, { recursive: true });
    const target = path.join(directory, `od-sandbox-v${ODSANDBOX_VERSION}-${sourceHash}.exe`);
    try { await access(target); return target; } catch { /* compile into a private random filename */ }
    const nonce = randomBytes(8).toString("hex"); const sourceName = `od-sandbox-${nonce}.cs`; const binaryName = `od-sandbox-${nonce}.exe`;
    const sourcePath = path.join(directory, sourceName); const binaryPath = path.join(directory, binaryName);
    const hostEnv = opts.hostEnv ?? process.env;
    const systemRoot = hostEnv.SystemRoot ?? hostEnv.SYSTEMROOT ?? "C:\\Windows";
    const candidates = ["Framework64", "Framework"].map(x => path.win32.join(systemRoot, "Microsoft.NET", x, "v4.0.30319", "csc.exe"));
    let compiler: string | undefined;
    for (const item of candidates) { try { await access(item); compiler = item; break; } catch { /* next */ } }
    if (!compiler) throw new Error("Windows 内置沙箱缺少 .NET Framework C# 编译器");
    const compileEnv = { SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: directory, TMP: directory, PATH: path.win32.join(systemRoot, "System32") };
    await writeFile(sourcePath, ODSANDBOX_SOURCE, { flag: "wx", mode: 0o600 });
    try {
      const result = await run(compiler, [...ODSANDBOX_CSC_FLAGS, `/out:${binaryName}`, sourceName], directory, compileEnv);
      if (result.code !== 0) throw new Error(`编译 Windows 内置沙箱失败（${result.code}）：${result.output}`);
      const version = await run(binaryPath, ["--version"], directory, compileEnv);
      if (version.code !== 0 || version.output !== `ODSANDBOX ${ODSANDBOX_VERSION}`) throw new Error("Windows 内置沙箱启动器版本核验失败");
      try { await rename(binaryPath, target); } catch (error) { await access(target).catch(() => { throw error; }); }
      return target;
    } finally { await rm(sourcePath, { force: true }); await rm(binaryPath, { force: true }); }
  };
  return () => cached ??= build().catch(error => { cached = null; throw error; });
}

/** Validate exact control bytes before each managed spawn; a successful probe is not transferable. */
export async function revalidateWindowsSandboxPolicy(policy: WrittenWindowsSandboxPolicy): Promise<void> {
  const info = await lstat(policy.policyPath);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("Windows 沙箱策略文件身份改变");
  const bytes = await readFile(policy.policyPath);
  if (createHash("sha256").update(bytes).digest("hex") !== policy.policyHash) throw new Error("Windows 沙箱策略已变化，拒绝执行");
}

/** Only call after ProcessManager has confirmed termination of the complete broker tree. */
export async function cleanupWindowsSandbox(helper: string, policy: WrittenWindowsSandboxPolicy, hostEnv: NodeJS.ProcessEnv = process.env): Promise<void> {
  await revalidateWindowsSandboxPolicy(policy);
  localPath(helper, "helper");
  const systemRoot = hostEnv.SystemRoot ?? hostEnv.SYSTEMROOT ?? "C:\\Windows";
  const result = await run(helper, ["cleanup", policy.policyPath, policy.policyHash], path.dirname(policy.policyPath), { SystemRoot: systemRoot, WINDIR: systemRoot });
  if (result.code !== 0 || !result.output.split(/\r?\n/).includes(`ODSANDBOX1 cleaned ${policy.policyHash}`)) throw new Error(`Windows 沙箱清理失败（${result.code}）：${result.output}`);
}
