// SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import path from "node:path";
import { gzipSync } from "node:zlib";
import type { SearchSnapshot, SearchSnapshotRequest } from "./local-search.ts";
import { WINDOWS_SEARCH_CSHARP, WINDOWS_SEARCH_POWERSHELL } from "./local-search-windows-source.ts";

const MAX_REQUEST_BYTES = 512 * 1024;
const MAX_PROCESS_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const badName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(?:\.|$)/i;

/** String checks precede spawning or any filesystem call, including for denyRead. */
function checkedAbsolute(file: unknown): string {
  if (typeof file !== "string" || file.length > 4096 || !/^[a-z]:[\\/]/i.test(file)) throw new Error("离线搜索需要明确的本地盘符绝对路径");
  const rest = file.replaceAll("/", "\\").slice(3).replace(/\\+$/, "");
  // eslint-disable-next-line no-control-regex -- Control characters are invalid Windows path components.
  if (rest && rest.split("\\").some((part) => !part || part === "." || part === ".." || /[:<>"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || badName.test(part))) {
    throw new Error("离线搜索不能访问设备名、数据流或含歧义的 Windows 路径");
  }
  return file;
}

function inside(file: string, directory: string): boolean {
  const relative = path.win32.relative(directory.toLowerCase(), file.toLowerCase());
  return relative === "" || (relative !== ".." && !relative.startsWith("..\\") && !path.win32.isAbsolute(relative));
}

function checkedRequest(request: SearchSnapshotRequest): SearchSnapshotRequest {
  checkedAbsolute(request.root);
  checkedAbsolute(request.cwd);
  for (const file of [request.tmpDir, request.stateDir]) if (file) checkedAbsolute(file);
  if (!Array.isArray(request.denyRead) || request.denyRead.length > 1024) throw new Error("离线搜索拒绝读取清单无效");
  for (const file of request.denyRead) if (file) checkedAbsolute(file);
  if (typeof request.contents !== "boolean" || !Number.isInteger(request.maxEntries) || request.maxEntries < 1 || request.maxEntries > 10_000
    || !Number.isInteger(request.maxFileBytes) || request.maxFileBytes < 1 || request.maxFileBytes > 1024 * 1024
    || !Number.isInteger(request.maxTotalBytes) || request.maxTotalBytes < 1 || request.maxTotalBytes > 8 * 1024 * 1024
    || !Number.isInteger(request.maxDepth ?? 32) || (request.maxDepth ?? 32) < 1 || (request.maxDepth ?? 32) > 32) throw new Error("离线搜索预算无效");
  const allowed = [request.cwd, request.tmpDir, request.stateDir].filter((entry): entry is string => !!entry);
  if (!allowed.some((directory) => inside(request.root, directory))) throw new Error("离线搜索只允许工作目录、私有临时目录或当前智能体状态目录");
  if (request.denyRead.some((forbidden) => forbidden && inside(request.root, forbidden)
    && ![request.tmpDir, request.stateDir].some((directory) => directory && inside(request.root, directory) && inside(directory, forbidden) && !inside(forbidden, directory)))) {
    throw new Error("这个搜索路径在拒绝读取清单里，不能读");
  }
  return {
    root: request.root, cwd: request.cwd, tmpDir: request.tmpDir ?? null, stateDir: request.stateDir ?? null,
    denyRead: [...request.denyRead], contents: request.contents, maxDepth: request.maxDepth ?? 32,
    maxEntries: request.maxEntries, maxFileBytes: request.maxFileBytes, maxTotalBytes: request.maxTotalBytes,
  };
}

// Compress only fixed source. The input request is never used to construct code or arguments.
const csharp = gzipSync(Buffer.from(WINDOWS_SEARCH_CSHARP, "utf8")).toString("base64");
const script = WINDOWS_SEARCH_POWERSHELL.replace("__OPENDOTS_CSHARP_GZIP__", csharp);
const compressed = gzipSync(Buffer.from(script, "utf8")).toString("base64");
// The first stdin line is exclusively this module's fixed compressed script. The
// remaining UTF-8 stream contains request data. Keep one Console.In reader: resetting
// InputEncoding after ReadLine could discard JSON already held in its input buffer.
const bootstrap = `$ErrorActionPreference='Stop';[Console]::InputEncoding=New-Object Text.UTF8Encoding($false);$b=[Convert]::FromBase64String([Console]::In.ReadLine());$m=New-Object IO.MemoryStream(,$b);$g=New-Object IO.Compression.GZipStream($m,[IO.Compression.CompressionMode]::Decompress);$r=New-Object IO.StreamReader($g,[Text.Encoding]::UTF8);try{$s=$r.ReadToEnd()}finally{$r.Dispose();$g.Dispose();$m.Dispose()};& ([ScriptBlock]::Create($s))`;
const encodedCommand = Buffer.from(bootstrap, "utf16le").toString("base64");

function decodeSnapshot(output: string, request: SearchSnapshotRequest): SearchSnapshot {
  let message: unknown;
  try { message = JSON.parse(output.replace(/^\uFEFF/, "")); }
  catch { throw new Error("Windows 本地搜索返回了无效结果"); }
  if (message === null || typeof message !== "object") throw new Error("Windows 本地搜索返回了无效结果");
  const result = message as { ok?: unknown; reason?: unknown; snapshot?: unknown };
  if (result.ok !== true) throw new Error(typeof result.reason === "string" ? result.reason.slice(0, 300) : "Windows 本地搜索无法安全读取路径");
  const snapshot = result.snapshot as Partial<SearchSnapshot> | null;
  if (!snapshot || !Array.isArray(snapshot.entries) || snapshot.entries.length > request.maxEntries || typeof snapshot.truncated !== "boolean" || !Number.isInteger(snapshot.skipped) || snapshot.skipped! < 0) {
    throw new Error("Windows 本地搜索返回了无效快照");
  }
  let bytes = 0;
  const entries = snapshot.entries.map((entry) => {
    if (!entry || typeof entry !== "object" || typeof entry.directory !== "boolean") throw new Error("Windows 本地搜索返回了无效文件项");
    checkedAbsolute(entry.path);
    if (!inside(entry.path, request.root)) throw new Error("Windows 本地搜索结果离开了搜索范围");
    const item: SearchSnapshot["entries"][number] = { path: entry.path, directory: entry.directory };
    if (entry.text !== undefined && entry.text !== null) {
      if (typeof entry.text !== "string" || entry.directory || !request.contents) throw new Error("Windows 本地搜索返回了无效文本");
      const size = Buffer.byteLength(entry.text, "utf8");
      bytes += size;
      if (size > request.maxFileBytes || bytes > request.maxTotalBytes) throw new Error("Windows 本地搜索结果超过读取预算");
      item.text = entry.text;
    }
    return item;
  });
  return { entries, truncated: snapshot.truncated, skipped: snapshot.skipped! };
}

/** The helper owns every open and enumeration; no checked path is reopened by native tools. */
export async function windowsSearchSnapshot(request: SearchSnapshotRequest, signal?: AbortSignal): Promise<SearchSnapshot> {
  const checked = checkedRequest(request);
  signal?.throwIfAborted();
  if (process.platform !== "win32") throw new Error("Windows 本地搜索后端只能在 Windows 上运行");
  const systemRoot = checkedAbsolute(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows");
  const executable = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (encodedCommand.length + executable.length + 128 >= 32767) throw new Error("Windows 本地搜索固定程序超过命令行上限");
  const input = Buffer.from(JSON.stringify(checked), "utf8");
  if (input.length > MAX_REQUEST_BYTES) throw new Error("Windows 本地搜索请求过大");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand], {
      // Trusted runtime startup is separate from the requested search root. The helper validates
      // inherited TEMP with no compiler before Add-Type. Host runtime/DOS mappings are trusted;
      // this environment never comes from request JSON, and startup never uses a search root.
      cwd: systemRoot,
      windowsHide: true,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: process.env.TEMP ?? path.win32.join(systemRoot, "Temp"), TMP: process.env.TEMP ?? path.win32.join(systemRoot, "Temp"), PATH: path.win32.join(systemRoot, "System32"), PSModulePath: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let finished = false;
    let length = 0;
    const chunks: Buffer[] = [];
    const finish = (error?: Error, snapshot?: SearchSnapshot): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      if (error) { child.kill(); reject(error); } else resolve(snapshot!);
    };
    const aborted = (): void => finish(new Error("Windows 本地搜索已取消"));
    const timer = setTimeout(() => finish(new Error("Windows 本地搜索超时")), TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (finished) return;
      length += chunk.length;
      if (length > MAX_PROCESS_BYTES) { finish(new Error("Windows 本地搜索结果超过进程输出上限")); return; }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (finished) return;
      length += chunk.length;
      if (length > MAX_PROCESS_BYTES) finish(new Error("Windows 本地搜索错误输出超过上限"));
    });
    child.once("error", () => finish(new Error("无法启动 Windows 本地搜索后端")));
    child.stdin.once("error", () => finish(new Error("无法向 Windows 本地搜索后端提交请求")));
    child.once("close", (code) => {
      if (finished) return;
      if (code !== 0) { finish(new Error("Windows 本地搜索无法安全初始化或读取路径")); return; }
      try { finish(undefined, decodeSnapshot(Buffer.concat(chunks).toString("utf8"), checked)); }
      catch (error) { finish(error instanceof Error ? error : new Error("Windows 本地搜索失败")); }
    });
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) { aborted(); return; }
    child.stdin.end(Buffer.concat([Buffer.from(`${compressed}\n`, "utf8"), input]));
  });
}
