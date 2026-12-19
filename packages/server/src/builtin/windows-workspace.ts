// SPDX-License-Identifier: GPL-3.0-or-later
// Trusted-side copy/writeback. No sandbox-controlled path is reopened by Node.
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { WINDOWS_SEARCH_POWERSHELL } from "../../../claude-runner/src/local-search-windows-source.ts";
import { WINDOWS_WORKSPACE_CSHARP } from "./windows-workspace-source.ts";

export interface WindowsWorkspaceLimits {
  maxEntries: number;
  maxDepth: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}
export interface PrepareWindowsWorkspaceInput {
  sourceRoot: string;
  /** Existing, trusted, current-user-owned base; must not overlap sourceRoot. */
  privateBase: string;
  /** Identity-bound short temporary base; required when cleanupPrivateBase is true. */
  privateBaseIdentity?: string;
  /** Use exclusive s/c children, then remove only the empty identity-bound base. */
  cleanupPrivateBase?: boolean;
  preset: "read_only" | "ask" | "workspace_write";
  denyRead: readonly string[];
  denyWrite: readonly string[];
  signal?: AbortSignal;
  limits?: Partial<WindowsWorkspaceLimits>;
  /** Absolute trusted host git executable. No source .git/config/hooks are copied. */
  initializeGit?: { executable: string };
  /** For a computer task, sourceRoot is the managed environment, not the work child. */
  hostEnvironment?: { agentId: string; generation: number };
}
export interface WindowsWorkspaceReconcileResult {
  written: string[];
  unchanged: number;
  /** Durable host-only journal; interrupted journals are never silently recovered. */
  journal: string | null;
}
export interface WindowsWorkspace {
  readonly originalRoot: string;
  readonly sandboxRoot: string;
  readonly root: string;
  readonly tmpDir: string;
  readonly runtimeDir: string;
  readonly controlDir: string;
  readonly policyDigest: string;
  reconcile(signal?: AbortSignal, expectedOutput?: string): Promise<WindowsWorkspaceReconcileResult>;
  /** Call only after the entire sandbox process tree is confirmed gone. */
  cleanup(options?: { discardFailed?: boolean }): Promise<void>;
}
export interface WindowsTemporaryBase {
  readonly path: string;
  readonly identity: string;
  /** Never recursively removes contents; safe to retry after workspace cleanup. */
  cleanupEmpty(): Promise<void>;
}
interface Entry { path: string; identity: string; sha256?: string; directory?: boolean; denyWrite?: boolean }
interface Prepared {
  sandboxRoot: string;
  controlDir: string;
  sourceIdentity: string;
  sandboxIdentity: string;
  controlIdentity: string;
  workspaceIdentity?: string;
  tmpIdentity?: string;
  outputIdentity?: string;
  baseline: Entry[];
}
interface Reconciled extends WindowsWorkspaceReconcileResult { baseline: Entry[] }
const defaults: WindowsWorkspaceLimits = { maxEntries: 10_000, maxDepth: 64, maxFileBytes: 16 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 };
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 24 * 1024 * 1024;
const badName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(?:\.|$)/i;

export function checkedWindowsWorkspacePath(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 4096 || !/^[a-z]:[\\/]/i.test(raw)) throw new Error("Windows workspace requires an explicit local drive path");
  const normalized = raw.replaceAll("/", "\\");
  const rest = normalized.slice(3).replace(/\\+$/, "");
  // eslint-disable-next-line no-control-regex -- Reject NT namespaces, ADS and ambiguous Win32 names before any I/O.
  if (rest && rest.split("\\").some(x => !x || x === "." || x === ".." || /[:<>"|?*\x00-\x1f]/.test(x) || /[. ]$/.test(x) || badName.test(x))) {
    throw new Error("Windows workspace path has ambiguous or device components");
  }
  return normalized.replace(/\\+$/, "") + (normalized.length === 3 ? "\\" : "");
}
function inside(parent: string, child: string): boolean {
  const relative = path.win32.relative(parent.toLowerCase(), child.toLowerCase());
  return relative === "" || (!path.win32.isAbsolute(relative) && relative !== ".." && !relative.startsWith("..\\"));
}
function limitsFor(values?: Partial<WindowsWorkspaceLimits>): WindowsWorkspaceLimits {
  const limits = { ...defaults, ...values };
  for (const key of Object.keys(defaults) as (keyof WindowsWorkspaceLimits)[]) {
    if (!Number.isInteger(limits[key]) || limits[key] < 1 || limits[key] > defaults[key]) throw new Error(`Invalid workspace budget: ${key}`);
  }
  return limits;
}
function relativeName(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 4096) return false;
  return value.split("/").every(x => {
    // eslint-disable-next-line no-control-regex -- The helper accepts only single Windows path components.
    return !!x && x !== "." && x !== ".." && !/[\\/:<>"|?*\x00-\x1f]/.test(x) && !/[. ]$/.test(x) && !badName.test(x);
  });
}
function checkedBaseline(raw: unknown, limits: WindowsWorkspaceLimits): Entry[] {
  if (!Array.isArray(raw) || raw.length > limits.maxEntries) throw new Error("Invalid Windows workspace baseline");
  const names = new Set<string>();
  return raw.map((value: Entry) => {
    if (!value || !relativeName(value.path) || typeof value.identity !== "string" || !/^[0-9a-f]{8}:[0-9a-f]{16}$/.test(value.identity)
      || (value.directory !== undefined && typeof value.directory !== "boolean") || (value.denyWrite !== undefined && typeof value.denyWrite !== "boolean")
      || (!value.directory && (typeof value.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sha256)))) throw new Error("Invalid Windows workspace baseline entry");
    const name = value.path.toLowerCase();
    if (names.has(name)) throw new Error("Duplicate Windows workspace baseline entry");
    names.add(name);
    return { path: value.path, identity: value.identity, sha256: value.sha256, directory: !!value.directory, denyWrite: !!value.denyWrite };
  });
}

// Reuse the already hardened trusted-runtime bootstrap: compiler TEMP is pinned
// before Add-Type, compiler descendants are in a kill-on-close Job, request paths
// are never used as compiler paths, and source/request streams remain separate.
const compressedSource = gzipSync(Buffer.from(WINDOWS_WORKSPACE_CSHARP, "utf8")).toString("base64");
const script = WINDOWS_SEARCH_POWERSHELL.replace("__OPENDOTS_CSHARP_GZIP__", compressedSource)
  .replaceAll("OpenDotsLocalSearchV1", "OpenDotsWindowsWorkspaceV1")
  .replaceAll("524288", String(MAX_REQUEST_BYTES));
const compressedScript = gzipSync(Buffer.from(script, "utf8")).toString("base64");
const bootstrap = `$ErrorActionPreference='Stop';[Console]::InputEncoding=New-Object Text.UTF8Encoding($false);$b=[Convert]::FromBase64String([Console]::In.ReadLine());$m=New-Object IO.MemoryStream(,$b);$g=New-Object IO.Compression.GZipStream($m,[IO.Compression.CompressionMode]::Decompress);$r=New-Object IO.StreamReader($g,[Text.Encoding]::UTF8);try{$s=$r.ReadToEnd()}finally{$r.Dispose();$g.Dispose();$m.Dispose()};& ([ScriptBlock]::Create($s))`;
const encodedCommand = Buffer.from(bootstrap, "utf16le").toString("base64");

async function helper<T>(request: object, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (process.platform !== "win32") throw new Error("Windows workspace helper requires Windows");
  const input = Buffer.from(JSON.stringify(request), "utf8");
  if (input.length > MAX_REQUEST_BYTES) throw new Error("Windows workspace request exceeds budget");
  const systemRoot = checkedWindowsWorkspacePath(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows");
  const executable = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand], {
      cwd: systemRoot, windowsHide: true,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: path.win32.join(systemRoot, "System32"), TEMP: process.env.TEMP ?? path.win32.join(systemRoot, "Temp"), TMP: process.env.TEMP ?? path.win32.join(systemRoot, "Temp"), PSModulePath: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = []; let bytes = 0; let failure: Error | null = null; let settled = false;
    const cancel = (error: Error): void => { if (!failure) failure = error; child.kill(); };
    const abort = (): void => cancel(new Error("Windows workspace operation cancelled; private changes were retained"));
    const timer = setTimeout(() => cancel(new Error("Windows workspace operation timed out; private changes were retained")), 120_000);
    child.stdout.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > MAX_OUTPUT_BYTES) cancel(new Error("Windows workspace helper output exceeds budget")); else chunks.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > MAX_OUTPUT_BYTES) cancel(new Error("Windows workspace helper output exceeds budget")); });
    const finish = (error?: Error, result?: T): void => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (error) reject(error); else resolve(result!);
    };
    child.once("error", () => finish(new Error("Cannot start Windows workspace helper")));
    child.stdin.once("error", () => cancel(new Error("Cannot send Windows workspace request")));
    child.once("close", (code) => {
      if (failure) { finish(failure); return; }
      if (code !== 0) { finish(new Error("Windows workspace helper failed")); return; }
      try {
        const output = JSON.parse(Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "")) as { ok?: unknown; reason?: unknown; result?: T };
        if (output?.ok !== true || !output.result) throw new Error(typeof output?.reason === "string" ? output.reason.slice(0, 400) : "Invalid Windows workspace result");
        finish(undefined, output.result);
      } catch (error) { finish(error instanceof Error ? error : new Error("Invalid Windows workspace result")); }
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    child.stdin.end(Buffer.concat([Buffer.from(`${compressedScript}\n`, "utf8"), input]));
  });
}

async function initializeGit(executable: string, sourceRoot: string, root: string, controlDir: string, tmpDir: string): Promise<void> {
  const checked = checkedWindowsWorkspacePath(executable);
  if (!/\.exe$/i.test(checked) || (await realpath(checked)).toLowerCase() !== checked.toLowerCase() || !(await lstat(checked)).isFile()) throw new Error("Workspace Git executable must be an absolute trusted regular executable");
  if (inside(path.win32.dirname(root), checked) || inside(sourceRoot, checked)) throw new Error("Workspace Git executable cannot come from the source or private workspace");
  const systemRoot = checkedWindowsWorkspacePath(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows");
  const env = {
    SystemRoot: systemRoot, WINDIR: systemRoot, PATH: `${path.win32.dirname(checked)};${path.win32.join(systemRoot, "System32")}`,
    HOME: controlDir, USERPROFILE: controlDir, TEMP: tmpDir, TMP: tmpDir,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL", GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  };
  const prefix = ["-c", `core.hooksPath=${path.win32.join(controlDir, "no-hooks")}`, "-c", "commit.gpgSign=false", "-c", "user.name=OpenDots", "-c", "user.email=workspace@opendots.invalid"];
  for (const args of [["init", "--template=", "--initial-branch=opendots-workspace"], ["add", "--force", "--all", "--", "."], ["commit", "--allow-empty", "--no-verify", "-m", "OpenDots private workspace baseline"]]) {
    await new Promise<void>((resolve, reject) => {
      execFile(checked, [...prefix, ...args], { cwd: root, env, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true }, (error) => {
        if (error) reject(error); else resolve();
      });
    });
  }
}

/** Secure only the platform-owned current-agent temporary directory. */
export async function secureWindowsWorkspaceBase(input: { agentTmpDir: string; platformTmpDir: string; signal?: AbortSignal }): Promise<string> {
  const agentTmpDir = checkedWindowsWorkspacePath(input.agentTmpDir), platformTmpDir = checkedWindowsWorkspacePath(input.platformTmpDir);
  const expectedParent = path.win32.join(platformTmpDir, "agents");
  if (path.win32.dirname(agentTmpDir).toLowerCase() !== expectedParent.toLowerCase()) throw new Error("Windows sandbox may secure only a current-agent platform temporary directory");
  const result = await helper<{ privateBase: string }>({ operation: "secureBase", privateBase: agentTmpDir, limits: defaults }, input.signal);
  if (typeof result.privateBase !== "string" || result.privateBase.toLowerCase() !== path.win32.join(agentTmpDir, "sandbox-private").toLowerCase()) throw new Error("Unexpected Windows sandbox private base");
  return result.privateBase;
}

const identityPattern = /^[0-9a-f]{8}:[0-9a-f]{16}$/;
const temporaryBasePattern = /^w-[0-9a-f]{32}$/;
const MAX_PRIVATE_TMP_PATH = 100;

async function cleanupWindowsTemporaryBase(privateBase: string, privateBaseIdentity: string): Promise<void> {
  await helper({ operation: "cleanupTempBase", privateBase, privateBaseIdentity, cleanupPrivateBase: true, limits: defaults });
}

/** Creates an exclusive private child without changing the shared OS temporary directory ACL. */
export async function createWindowsTemporaryBase(input: { parent?: string; signal?: AbortSignal } = {}): Promise<WindowsTemporaryBase> {
  const parent = checkedWindowsWorkspacePath(input.parent ?? tmpdir());
  // PSEC appends its private package suffix to TEMP. Leave room for that suffix
  // and legacy PowerShell/CLR cache names, even when long paths are enabled.
  if (path.win32.join(parent, `w-${"0".repeat(32)}`, "s", "tmp").length > MAX_PRIVATE_TMP_PATH) {
    throw new Error("Windows sandbox temporary path exceeds the 100-character budget; a shorter OS temporary directory is required");
  }
  const result = await helper<{ path: string; identity: string }>({ operation: "secureTempBase", privateBase: parent, limits: defaults }, input.signal);
  const privateBase = checkedWindowsWorkspacePath(result.path);
  if (path.win32.dirname(privateBase).toLowerCase() !== parent.toLowerCase() || !temporaryBasePattern.test(path.win32.basename(privateBase)) || !identityPattern.test(result.identity)) {
    throw new Error("Unexpected Windows sandbox temporary base");
  }
  return Object.freeze({ path: privateBase, identity: result.identity, cleanupEmpty: () => cleanupWindowsTemporaryBase(privateBase, result.identity) });
}

export async function prepareWindowsWorkspace(input: PrepareWindowsWorkspaceInput): Promise<WindowsWorkspace> {
  const sourceRoot = checkedWindowsWorkspacePath(input.sourceRoot);
  const privateBase = checkedWindowsWorkspacePath(input.privateBase);
  const privateBaseIdentity = input.privateBaseIdentity;
  const cleanupPrivateBase = input.cleanupPrivateBase === true;
  if (privateBaseIdentity !== undefined && !identityPattern.test(privateBaseIdentity)) throw new Error("Invalid Windows private base identity");
  if (cleanupPrivateBase && (!privateBaseIdentity || !temporaryBasePattern.test(path.win32.basename(privateBase)))) throw new Error("Temporary workspace cleanup requires an identity-bound w-32hex base");
  if (inside(sourceRoot, privateBase) || inside(privateBase, sourceRoot)) throw new Error("Private workspace and source root must not overlap");
  const hostEnvironment = input.hostEnvironment ? { ...input.hostEnvironment } : undefined;
  if (hostEnvironment) {
    const { agentId, generation } = hostEnvironment;
    if (!agentId || agentId.length > 128 || !Number.isSafeInteger(generation) || generation < 1 || input.initializeGit) {
      throw new Error("Invalid computer task environment or Git initialization request");
    }
    const agentRoot = path.win32.dirname(sourceRoot);
    const expectedHash = createHash("sha256").update(agentId).digest("hex").slice(0, 12);
    if (path.win32.basename(sourceRoot) !== `env-${generation}` || path.win32.basename(agentRoot) !== expectedHash ||
      path.win32.basename(path.win32.dirname(agentRoot)).toLowerCase() !== "host-work") {
      throw new Error("Windows computer task requires the matching managed host-work directory");
    }
  }
  if (!["read_only", "ask", "workspace_write"].includes(input.preset)) throw new Error("Windows sandbox does not support full-access workspace mode");
  if (input.denyRead.length > 1024 || input.denyWrite.length > 1024) throw new Error("Windows workspace protection list exceeds budget");
  const denyRead = input.denyRead.map(checkedWindowsWorkspacePath), denyWrite = input.denyWrite.map(checkedWindowsWorkspacePath);
  const limits = limitsFor(input.limits);
  const common = { sourceRoot, privateBase, privateBaseIdentity, cleanupPrivateBase, preset: input.preset, denyRead, denyWrite, limits,
    ...(hostEnvironment ? { hostAgentId: hostEnvironment.agentId, hostGeneration: hostEnvironment.generation } : {}),
  };
  let prepared: Prepared;
  try { prepared = await helper<Prepared>({ ...common, operation: "prepare" }, input.signal); }
  catch (error) {
    if (cleanupPrivateBase) await cleanupWindowsTemporaryBase(privateBase, privateBaseIdentity!).catch(() => {});
    throw error;
  }
  prepared.baseline = checkedBaseline(prepared.baseline, limits);
  if (hostEnvironment && ![prepared.workspaceIdentity, prepared.tmpIdentity, prepared.outputIdentity].every((id) => typeof id === "string" && identityPattern.test(id))) {
    throw new Error("Windows workspace helper did not identify the private computer task directories");
  }
  for (const [name, prefix] of [["sandboxRoot", "wsb-"], ["controlDir", "wsb-control-"]] as const) {
    const file = checkedWindowsWorkspacePath(prepared[name]);
    const basename = path.win32.basename(file);
    const validName = cleanupPrivateBase ? basename === (name === "sandboxRoot" ? "s" : "c") : new RegExp(`^${prefix}[0-9a-f]{32}$`).test(basename);
    if (path.win32.dirname(file).toLowerCase() !== privateBase.toLowerCase() || !validName) throw new Error("Windows workspace helper returned an unexpected private directory");
  }
  const root = path.win32.join(prepared.sandboxRoot, "workspace"), tmpDir = path.win32.join(prepared.sandboxRoot, "tmp"), runtimeDir = path.win32.join(prepared.sandboxRoot, "runtime");
  const policyDigest = createHash("sha256").update(JSON.stringify({ version: 1, ...common, ...prepared })).digest("hex");
  let closed = false, busy = false, failed = false;
  const request = (operation: string) => ({ ...common, ...prepared, operation });
  const workspace: WindowsWorkspace = Object.freeze({
    originalRoot: sourceRoot, sandboxRoot: prepared.sandboxRoot, root, tmpDir, runtimeDir, controlDir: prepared.controlDir, policyDigest,
    async reconcile(signal?: AbortSignal, expectedOutput?: string): Promise<WindowsWorkspaceReconcileResult> {
      if (closed || busy || failed) throw new Error("Windows workspace is closed, busy or retained after a failed writeback");
      if (expectedOutput !== undefined && (!hostEnvironment || input.preset === "read_only" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.log$/.test(expectedOutput))) {
        throw new Error("Invalid expected computer task output filename");
      }
      busy = true;
      try {
        const output = await helper<Reconciled>({ ...request("reconcile"), expectedOutput }, signal);
        const baseline = checkedBaseline(output.baseline, limits);
        if (!Array.isArray(output.written) || output.written.some(x => !relativeName(x)) || !Number.isInteger(output.unchanged) || output.unchanged < 0
          || (output.journal !== null && (typeof output.journal !== "string" || !inside(prepared.controlDir, checkedWindowsWorkspacePath(output.journal))))) throw new Error("Invalid Windows workspace writeback result");
        prepared.baseline = baseline;
        return { written: [...output.written], unchanged: output.unchanged, journal: output.journal };
      } catch (error) { failed = true; throw error; }
      finally { busy = false; }
    },
    async cleanup(options?: { discardFailed?: boolean }): Promise<void> {
      if (closed) return;
      if (busy) throw new Error("Cannot clean an active Windows workspace");
      if (failed && options?.discardFailed !== true) throw new Error(`Failed workspace and recovery journal retained at ${prepared.sandboxRoot} and ${prepared.controlDir}`);
      await helper(request("cleanup"));
      closed = true;
    },
  });
  if (input.initializeGit) {
    try { await initializeGit(input.initializeGit.executable, sourceRoot, root, prepared.controlDir, tmpDir); }
    catch (error) { await workspace.cleanup().catch(() => {}); throw error; }
  }
  return workspace;
}
