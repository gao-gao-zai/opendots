// SPDX-License-Identifier: GPL-3.0-or-later
// 在服务器上 clone（m7-spec 第 10 节，L1 块）：助手这一头的 project.clone。
//
// 过程（10.3）：
//   1. 核对目标：父目录要存在（取它的 realpath，临时目录和目标都放在 realpath 过的父目录下，同一个文件系统），
//      目标不存在或是空目录，不在助手自己的目录 `~/.opendots-remote` 里。
//   2. 建同级临时目录 `<目标>.opendots-clone-<随机数>`，在里面 `git clone --progress`。clone 的进程照 4.2 记运行记录
//      （kind 是 clone，scratch 是临时目录，归助手自己管），进度经事件 clone.progress 发回。
//   3. 成功（进程树确认结束、退出码 0）：临时目录改名成目标，回目标的 realpath 和 HEAD 指的分支。
//   4. 失败、本机取消：只删自己建的临时目录，目标不动，错误里带 stderr 的末尾（地址里的用户信息打码）。
//   5. 断线：收尾（ProcessService.shutdown）杀进程、删临时目录；来不及的（助手被 SIGKILL）下次连上按运行记录删（4.4）。
//
// git 的参数（10.2）：`git -c protocol.allow=never -c protocol.https.allow=always -c protocol.ssh.allow=always clone --progress
// [--branch <分支>] -- <地址> <临时目录>`。`-c` 放在 clone 前面（只管这一次，不写进 clone 出来的仓库的配置）；不加 --recurse-submodules。
// 环境：GIT_TERMINAL_PROMPT=0；不设 GIT_SSH_COMMAND（用服务器默认的 ssh、你在服务器上的密钥和 ~/.ssh/config）；
// 代理照 9.1：机器设置里填了就用它，没填就用服务器环境里的；NO_PROXY、no_proxy 并上回环地址。
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename } from "node:fs/promises";
import { posix } from "node:path";
import { cloneBranchProblem, redactUrlUserinfo } from "./protocol/clone.ts";
import { type Handler, OpError } from "./protocol/rpc.ts";
import {
  CLONE_ERROR,
  type CloneProgressEvt,
  type Evt,
  type LocalHello,
  type ProjectCloneParams,
  projectCloneParamsSchema,
  type ProjectCloneResult,
  RPC_ERROR,
} from "./protocol/schema.ts";
import { isInside } from "./proc/layout.ts";
import { PROC_ERROR, type ProcessService } from "./proc/service.ts";

/** 从助手自己的环境（sshd 给的，非登录 shell）带给 git 的变量：git 找凭据、ssh 找密钥、证书要用的。 */
const BASE_ENV: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "TZ",
  "TMPDIR",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "SSH_AUTH_SOCK",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
];

/** 代理变量（9.1）。 */
const PROXY_ENV: readonly string[] = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
const LOOPBACK = ["127.0.0.1", "localhost", "::1"];

/** 并上回环地址（9.1"两条路都保证 NO_PROXY、no_proxy 带回环地址"）。 */
function withLoopback(v: string | undefined): string {
  const parts = (v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  for (const l of LOOPBACK) if (!parts.includes(l)) parts.push(l);
  return parts.join(",");
}

/** git clone 的环境（10.2、9.1）。不继承助手别的环境变量。 */
export function cloneEnv(serverEnv: NodeJS.ProcessEnv, settings: LocalHello["settings"]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of [...BASE_ENV, ...settings.inheritEnv]) {
    const v = serverEnv[k];
    if (v !== undefined && !v.includes("\0")) env[k] = v;
  }
  for (const k of PROXY_ENV) delete env[k];
  const p = settings.proxy;
  if (p.https !== undefined || p.http !== undefined || p.all !== undefined || p.noProxy !== undefined) {
    // 填了就用机器设置的，服务器环境里的代理变量不继承
    const set = (names: [string, string], v: string | undefined): void => {
      if (v === undefined) return;
      env[names[0]] = v;
      env[names[1]] = v;
    };
    set(["HTTPS_PROXY", "https_proxy"], p.https);
    set(["HTTP_PROXY", "http_proxy"], p.http);
    set(["ALL_PROXY", "all_proxy"], p.all);
    const no = withLoopback(p.noProxy);
    env.NO_PROXY = no;
    env.no_proxy = no;
  } else {
    for (const k of PROXY_ENV) {
      const v = serverEnv[k];
      if (v !== undefined && !v.includes("\0")) env[k] = v;
    }
    const no = withLoopback(serverEnv.NO_PROXY ?? serverEnv.no_proxy);
    env.NO_PROXY = no;
    env.no_proxy = no;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/** git 的参数（10.2）。 */
export function cloneArgs(url: string, dir: string, branch: string | null): string[] {
  return [
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
    "-c",
    "protocol.ssh.allow=always",
    "clone",
    "--progress",
    ...(branch === null ? [] : ["--branch", branch]),
    "--",
    url,
    dir,
  ];
}

/** git --progress 的一行 → 阶段和百分比（"Receiving objects:  45% (450/1000)" → Receiving objects、45）。 */
export function parseProgressLine(line: string): { phase: string; percent: number | null } | null {
  const m = /^(?:remote: )?([^:\n]{1,100}):\s+(\d{1,3})%/.exec(line.trim());
  if (m !== null) return { phase: m[1]!.trim(), percent: Math.min(100, Number(m[2])) };
  const c = /^(Cloning into|正克隆到)/.exec(line.trim());
  if (c !== null) return { phase: "Cloning", percent: null };
  return null;
}

/** 失败时给人看的提示（10.2：服务器上的 ssh 第一次连 git 主机要确认指纹，不替你接受）。 */
function hintFor(tail: string): string | null {
  if (/Host key verification failed|No [A-Z0-9-]+ host key is known|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(tail)) {
    return "服务器上的 ssh 还没确认过这台 git 主机的指纹（或者指纹变了）。请先在服务器上手动连一次（比如 ssh -T git@<主机>）确认指纹，再来 clone；OpenDots 不替你接受指纹。";
  }
  if (/could not read (Username|Password)|Authentication failed|Permission denied \(publickey/i.test(tail)) {
    return "服务器上的 git 凭据不能用：clone 用的是服务器自己的凭据（credential helper、ssh 密钥），请在服务器上配好。";
  }
  return null;
}

const STDERR_TAIL_BYTES = 16 * 1024;

export interface CloneServiceOptions {
  service: ProcessService;
  /** `~/.opendots-remote`：目标不能放在这里面。 */
  root: string;
  log: (line: string) => void;
  /** 服务器的环境（默认助手自己的 process.env：sshd 给的，非登录 shell 里已有代理变量，X4）。 */
  serverEnv?: NodeJS.ProcessEnv;
  /** 进度事件最多多久发一次（阶段变了马上发）。 */
  progressIntervalMs?: number;
  randomHex?: () => string;
}

export class CloneService {
  private readonly o: CloneServiceOptions;

  constructor(o: CloneServiceOptions) {
    this.o = o;
  }

  handler(deps: { hello: LocalHello; emit: (evt: Evt) => void }): Handler {
    return (params, ctx) => this.clone(projectCloneParamsSchema.parse(params), deps, ctx.signal);
  }

  private async clone(p: ProjectCloneParams, deps: { hello: LocalHello; emit: (evt: Evt) => void }, signal: AbortSignal): Promise<ProjectCloneResult> {
    const svc = this.o.service;
    const target = await this.checkTarget(p.targetPath);
    const base = posix.basename(target);
    const parent = posix.dirname(target);
    // 1～2：同级临时目录
    let tmp = "";
    for (let i = 0; ; i++) {
      tmp = posix.join(parent, `${base}.opendots-clone-${this.o.randomHex?.() ?? randomBytes(8).toString("hex")}`);
      try {
        await mkdir(tmp);
        break;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EEXIST" && i < 5) continue;
        throw new OpError(CLONE_ERROR.badTarget, `建不了临时目录 ${tmp}：${errText(e)}`);
      }
    }
    const env = cloneEnv(this.o.serverEnv ?? process.env, deps.hello.settings);
    const git = deps.hello.settings.paths.git ?? "git";
    let tail = Buffer.alloc(0);
    let lastPhase: string | null = null;
    let lastEmit = 0;
    let pendingLine = "";
    const interval = this.o.progressIntervalMs ?? 250;
    const onLine = (line: string): void => {
      const pr = parseProgressLine(line);
      if (pr === null) return;
      const now = Date.now();
      if (pr.phase === lastPhase && now - lastEmit < interval && pr.percent !== 100) return;
      lastPhase = pr.phase;
      lastEmit = now;
      const evt: CloneProgressEvt = { event: "clone.progress", cloneId: p.cloneId, phase: pr.phase.slice(0, 100), percent: pr.percent };
      deps.emit(evt);
    };
    const onStderr = (chunk: Buffer): void => {
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > STDERR_TAIL_BYTES) tail = tail.subarray(tail.length - STDERR_TAIL_BYTES);
      const parts = (pendingLine + chunk.toString("utf8")).split(/[\r\n]/);
      pendingLine = parts.pop() ?? "";
      if (pendingLine.length > 4096) pendingLine = "";
      for (const line of parts) if (line !== "") onLine(line);
    };
    let run;
    try {
      run = await svc.spawnOwned({
        processId: p.cloneId,
        kind: "clone",
        command: git,
        args: cloneArgs(p.url, tmp, p.branch),
        cwd: parent,
        env,
        scratch: tmp,
        onStderr,
      });
    } catch (e) {
      await svc.removeScratch(tmp, "clone");
      if (e instanceof OpError && e.code === PROC_ERROR.commandNotFound) throw new OpError(CLONE_ERROR.gitNotFound, `服务器上找不到 git：${e.message}`);
      throw e;
    }
    // 本机取消或断线：断线时收尾那头去杀、删；本机取消时这里杀、删
    const aborted = new Promise<"aborted">((resolve) => {
      if (signal.aborted) resolve("aborted");
      else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
    });
    const outcome = await Promise.race([run.exited, aborted]);
    if (outcome === "aborted") {
      if (svc.isClosing) throw new OpError(RPC_ERROR.cancelled, "连接断了");
      const killed = await svc.terminateOwned(p.cloneId);
      if (killed.exited) {
        await run.exited;
        await svc.removeScratch(tmp, "clone");
        await svc.forgetOwned(p.cloneId).catch((e: unknown) => this.o.log(`删 clone 的运行记录失败：${errText(e)}`));
      } else {
        this.o.log(`clone ${p.cloneId} 被取消，进程没能确认结束，临时目录和记录留着下次清`);
      }
      throw new OpError(RPC_ERROR.cancelled, "本机取消了");
    }
    if (svc.isClosing) throw new OpError(RPC_ERROR.cancelled, "连接断了");
    const { code, signal: sig } = outcome;
    if (code !== 0) {
      await svc.removeScratch(tmp, "clone");
      await svc.forgetOwned(p.cloneId).catch((e: unknown) => this.o.log(`删 clone 的运行记录失败：${errText(e)}`));
      const text = redactUrlUserinfo(tail.toString("utf8"))
        .split(/[\r\n]/)
        .map((l) => l.trimEnd())
        .filter((l) => l !== "" && parseProgressLine(l) === null)
        .slice(-20)
        .join("\n")
        .slice(-2000);
      const hint = hintFor(text);
      const why = code === null ? `git clone 被信号 ${sig ?? "?"} 结束` : `git clone 退出码 ${code}`;
      throw new OpError(CLONE_ERROR.cloneFailed, [hint, `${why}${text ? `：\n${text}` : ""}`].filter(Boolean).join("\n"));
    }
    // 3：改名成目标。目标在这期间被建了（不再是空目录）时 rename 会失败：删临时目录，目标不动
    try {
      await this.recheckTarget(target);
      await rename(tmp, target);
    } catch (e) {
      await svc.removeScratch(tmp, "clone");
      await svc.forgetOwned(p.cloneId).catch(() => {});
      if (e instanceof OpError) throw e;
      throw new OpError(CLONE_ERROR.renameFailed, `clone 好了，但没能改名成 ${target}：${errText(e)}（临时目录已删，目标没动）`);
    }
    await svc.forgetOwned(p.cloneId).catch((e: unknown) => this.o.log(`删 clone 的运行记录失败：${errText(e)}`));
    const rootPath = await realpath(target);
    return { rootPath, defaultBranch: await headBranch(rootPath) };
  }

  /** 1：父目录要存在、是目录；目标不存在或是空目录（不是符号链接）；不在助手自己的目录里。返回放在 realpath 过的父目录下的目标。 */
  private async checkTarget(targetPath: string): Promise<string> {
    const parent = posix.dirname(targetPath);
    let realParent: string;
    try {
      realParent = await realpath(parent);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new OpError(CLONE_ERROR.parentMissing, `父目录 ${parent} 不存在`);
      throw new OpError(CLONE_ERROR.badTarget, `读不了父目录 ${parent}：${errText(e)}`);
    }
    if (!(await lstat(realParent)).isDirectory()) throw new OpError(CLONE_ERROR.badTarget, `${parent} 不是目录`);
    const target = posix.join(realParent, posix.basename(targetPath));
    let realRoot = this.o.root;
    try {
      realRoot = await realpath(this.o.root);
    } catch {
      // 助手的根目录一定在（助手就在里面跑）；读不了就按原样比
    }
    for (const r of new Set([this.o.root, realRoot])) {
      if (target === r || isInside(r, target) || isInside(target, r)) throw new OpError(CLONE_ERROR.badTarget, `目标目录不能是 OpenDots 自己的目录 ${this.o.root} 或者在它里面、上面`);
    }
    await this.recheckTarget(target);
    return target;
  }

  private async recheckTarget(target: string): Promise<void> {
    let st;
    try {
      st = await lstat(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new OpError(CLONE_ERROR.badTarget, `读不了目标 ${target}：${errText(e)}`);
    }
    if (!st.isDirectory()) throw new OpError(CLONE_ERROR.targetExists, `目标 ${target} 已经存在，不是空目录`);
    if ((await readdir(target)).length > 0) throw new OpError(CLONE_ERROR.targetExists, `目标 ${target} 已经存在，不是空目录`);
  }
}

/** `.git/HEAD` 指的分支（"ref: refs/heads/<分支>"）；指的不是分支、读不了时为 null。 */
async function headBranch(root: string): Promise<string | null> {
  try {
    const text = await readFile(posix.join(root, ".git", "HEAD"), "utf8");
    const m = /^ref: refs\/heads\/(.+)\n?$/.exec(text);
    if (m === null) return null;
    const b = m[1]!.trim();
    return cloneBranchProblem(b) === null ? b : null;
  } catch {
    return null;
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
