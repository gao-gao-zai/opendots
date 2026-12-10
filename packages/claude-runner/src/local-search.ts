// SPDX-License-Identifier: MIT
// 离线搜索的唯一执行入口。原生 CLI 不遍历路径；后端只返回已核对的本地快照。
import path from "node:path";
import { Worker } from "node:worker_threads";
import { posixSearchSnapshot } from "./local-search-posix.ts";
import { windowsSearchSnapshot } from "./local-search-windows.ts";
import type { PermissionContext } from "./permissions.ts";

export interface SearchSnapshotRequest {
  root: string;
  cwd: string;
  tmpDir?: string | null;
  stateDir?: string | null;
  denyRead: readonly string[];
  contents: boolean;
  maxDepth?: number;
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface SearchSnapshot {
  entries: Array<{ path: string; directory: boolean; text?: string }>;
  truncated: boolean;
  skipped: number;
}

export type LocalSearchTool = "Grep" | "Glob" | "LS";
export type SearchSnapshotReader = (request: SearchSnapshotRequest, signal?: AbortSignal) => Promise<SearchSnapshot>;

export function searchWithin(file: string, directory: string): boolean {
  const normalize = (p: string): string => process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;
  const relative = path.relative(normalize(directory), normalize(file));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** 纯字符串核对；不因校验 UNC、设备或父目录跳转而触及它们。 */
export function localSearchPathProblem(file: string): string | null {
  const slash = file.replaceAll("\\", "/");
  if (!file.trim() || file.includes("\0") || file.length > 4096) return "本地搜索路径为空、过长或包含无效字符";
  if (slash.startsWith("//") || /^\/(?:\?\?|Device)(?:\/|$)/i.test(slash)) return "离线搜索不能访问 UNC 或网络设备路径";
  if (slash.split("/").includes("..")) return "本地搜索路径不能包含父目录跳转 ..";
  if (process.platform === "win32") {
    if (/^[a-z]:[^/]/i.test(slash) || /^[a-z]:$/i.test(slash) || (slash.startsWith("/") && !slash.startsWith("//"))) return "本地搜索需要明确的本地绝对路径或工作目录内的相对路径";
    const components = slash.replace(/^[a-z]:\//i, "").split("/").filter((part) => part !== "." && part !== "");
    // eslint-disable-next-line no-control-regex -- Control characters are invalid Windows path components.
    if (components.some((part) => /[:<>"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(?:\.|$)/i.test(part))) return "本地搜索不能访问设备名、数据流或含歧义的 Windows 路径";
  }
  return null;
}

export function localSearchRoot(ctx: PermissionContext, input: Record<string, unknown>): string {
  if (input.path !== undefined && typeof input.path !== "string") throw new Error("本地搜索 path 必须是字符串");
  const raw = typeof input.path === "string" ? input.path : ctx.cwd;
  for (const file of [raw, ctx.cwd, ctx.tmpDir, ctx.stateDir, ...ctx.denyRead]) {
    if (!file) continue;
    const problem = localSearchPathProblem(file);
    if (problem) throw new Error(problem);
  }
  const root = path.resolve(ctx.cwd, raw);
  if (![ctx.cwd, ctx.tmpDir, ctx.stateDir].some((own) => own && searchWithin(root, path.resolve(own)))) throw new Error("离线搜索只允许工作目录、私有临时目录或当前智能体状态目录");
  const own = [ctx.tmpDir, ctx.stateDir].filter((p): p is string => !!p);
  if (searchWithin(root, path.resolve("/proc")) || ctx.denyRead.some((d) => d && searchWithin(root, path.resolve(d))
    && !own.some((p) => !searchWithin(path.resolve(d), path.resolve(p)) && searchWithin(path.resolve(p), path.resolve(d)) && searchWithin(root, path.resolve(p))))) throw new Error("这个搜索路径在拒绝读取清单里，不能读");
  return root;
}

const ALLOWED_INPUTS: Record<LocalSearchTool, ReadonlySet<string>> = {
  Grep: new Set(["path", "pattern", "glob", "output_mode", "-i", "head_limit"]),
  Glob: new Set(["path", "pattern"]),
  LS: new Set(["path"]),
};

export function validateLocalSearch(tool: LocalSearchTool, input: Record<string, unknown>, ctx: PermissionContext): string {
  const extra = Object.keys(input).find((key) => !ALLOWED_INPUTS[tool].has(key));
  if (extra) throw new Error(`本地 ${tool} 暂不支持参数 ${extra}，请移除后重试`);
  if (tool !== "LS" && (typeof input.pattern !== "string" || input.pattern.length === 0 || input.pattern.length > 1024)) throw new Error("搜索 pattern 必须是 1 至 1024 字符的字符串");
  if (input.glob !== undefined && (typeof input.glob !== "string" || !input.glob || input.glob.length > 1024)) throw new Error("搜索 glob 必须是 1 至 1024 字符的字符串");
  if (input["-i"] !== undefined && typeof input["-i"] !== "boolean") throw new Error("搜索 -i 必须是布尔值");
  if (input.output_mode !== undefined && !["content", "files_with_matches", "count"].includes(input.output_mode as string)) throw new Error("不支持这个搜索 output_mode");
  if (input.head_limit !== undefined && (!Number.isInteger(input.head_limit) || (input.head_limit as number) < 1 || (input.head_limit as number) > 500)) throw new Error("搜索 head_limit 必须是 1 至 500 的整数");
  return localSearchRoot(ctx, input);
}

// 只在独立 Worker 中匹配快照；用户的正则/Glob 不能占住主线程，也没有拼接进代码。
const MATCH_SOURCE = String.raw`
const {parentPort,workerData:d}=require('node:worker_threads');
const path=require('node:path');
// Keep the Node 22 remote runner compatible; path.matchesGlob requires a later minor.
function glob(pattern){
 const expanded=[];
 function expand(value,depth=0){
  if(depth>8||expanded.length>=32)throw Error('Glob 花括号展开过多');
  const start=value.indexOf('{');
  if(start<0){expanded.push(value);return;}
  let end=start+1,nesting=1;
  for(;end<value.length&&nesting;end++){if(value[end]==='{')nesting++;if(value[end]==='}')nesting--;}
  if(nesting)throw Error('Glob 花括号未闭合');
  const choices=[];let from=start+1,level=0;
  for(let i=from;i<end-1;i++){
   if(value[i]==='{')level++;if(value[i]==='}')level--;
   if(value[i]===','&&level===0){choices.push(value.slice(from,i));from=i+1;}
  }
  choices.push(value.slice(from,end-1));
  if(choices.length<2)throw Error('Glob 花括号需要逗号分隔的备选值');
  for(const choice of choices)expand(value.slice(0,start)+choice+value.slice(end),depth+1);
 }
 expand(pattern.replaceAll('\\','/').replace(/^\.\//,''));
 return expanded.map(value=>{
  let out='^';
  for(let i=0;i<value.length;i++){
   const c=value[i];
   if(c==='*'){
    if(value[i+1]==='*'){while(value[i+1]==='*')i++;if(value[i+1]==='/'){i++;out+='(?:.*/)?';}else out+='.*';}
    else out+='[^/]*';
   }else if(c==='?')out+='[^/]';
   else if(c==='['){
    const end=value.indexOf(']',i+1);if(end<0)throw Error('Glob 字符组未闭合');
    let cls=value.slice(i+1,end);if(!cls||cls.includes('/'))throw Error('Glob 字符组无效');
    if(cls[0]==='!')cls='^'+cls.slice(1);out+='(?!/)['+cls+']';i=end;
   }else out+=c.replace(/[\\^$.*+?()[\]{}|]/g,'\\$&');
  }
  return new RegExp(out+'$');
 });
}
try {
 const out=[]; let limited=false;
 const limit=d.input.head_limit??200;
 const regexp=d.tool==='Grep'?new RegExp(d.input.pattern,d.input['-i']?'i':''):null;
 const globs=d.tool==='Glob'?glob(d.input.pattern):d.input.glob?glob(d.input.glob):null;
 // Grep file filters such as *.ts apply at every depth; Glob patterns remain
 // relative to the search root. Filters containing a separator retain that scope.
 const grepBasename=d.tool==='Grep'&&d.input.glob&&!d.input.glob.replaceAll('\\','/').includes('/');
 const matchesGlob=value=>globs.some(pattern=>pattern.test(grepBasename?path.posix.basename(value):value));
 for(const entry of d.snapshot.entries){
  const rel=path.relative(d.root,entry.path).replaceAll('\\','/')||path.basename(entry.path);
  if(d.tool==='LS'){
   if(!rel.includes('/'))out.push({path:entry.path,directory:entry.directory});
  }else if(d.tool==='Glob'){
   if(matchesGlob(rel))out.push({path:entry.path,directory:entry.directory});
  }else if(!entry.directory&&typeof entry.text==='string'&&(!globs||matchesGlob(rel))){
   const mode=d.input.output_mode??'files_with_matches'; let count=0;
   const lines=entry.text.split(/\r?\n/);
   for(let i=0;i<lines.length;i++){
    if(!regexp.test(lines[i]))continue;
    count++;
    if(mode==='content')out.push({path:entry.path,line:i+1,text:lines[i].slice(0,2000)});
    if(mode==='files_with_matches')break;
    if(out.length>=limit){limited=true;break;}
   }
   if(count&&mode!=='content')out.push(mode==='count'?{path:entry.path,count}:{path:entry.path});
  }
  if(out.length>=limit){limited=true;break;}
 }
 parentPort.postMessage({ok:true,result:{results:out.slice(0,limit),truncated:d.snapshot.truncated||limited,skipped:d.snapshot.skipped}});
}catch(e){parentPort.postMessage({ok:false,reason:'搜索表达式无效：'+String(e.message).slice(0,300)});}
`;

function matchSnapshot(tool: LocalSearchTool, input: Record<string, unknown>, root: string, snapshot: SearchSnapshot, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(MATCH_SOURCE, { eval: true, workerData: { tool, input, root, snapshot }, resourceLimits: { maxOldGenerationSizeMb: 64 } });
    let finished = false;
    const finish = (error?: Error, value?: string): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      void worker.terminate();
      if (error) reject(error); else resolve(value!);
    };
    const abort = (): void => finish(new Error("本地搜索已取消"));
    const timer = setTimeout(() => finish(new Error("搜索表达式执行超时，请简化 pattern")), 2000);
    worker.once("message", (message: { ok: boolean; result?: unknown; reason?: string }) => message.ok ? finish(undefined, JSON.stringify(message.result)) : finish(new Error(message.reason ?? "本地搜索匹配失败")));
    worker.once("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
    worker.once("exit", (code) => { if (code !== 0) finish(new Error("本地搜索匹配进程已停止")); });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export async function executeLocalSearch(tool: LocalSearchTool, input: Record<string, unknown>, ctx: PermissionContext, signal?: AbortSignal, reader: SearchSnapshotReader = process.platform === "win32" ? windowsSearchSnapshot : posixSearchSnapshot): Promise<string> {
  const root = validateLocalSearch(tool, input, ctx);
  const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(20_000)]);
  bounded.throwIfAborted();
  const snapshot = await reader({ root, cwd: ctx.cwd, tmpDir: ctx.tmpDir, stateDir: ctx.stateDir, denyRead: ctx.denyRead, contents: tool === "Grep", maxDepth: tool === "LS" ? 1 : 32, maxEntries: 10_000, maxFileBytes: 256 * 1024, maxTotalBytes: 4 * 1024 * 1024 }, bounded);
  bounded.throwIfAborted();
  return matchSnapshot(tool, input, root, snapshot, bounded);
}
