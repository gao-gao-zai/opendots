// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 读服务器上的文件（m7-spec 第 7 节，D1）：`ws.read`、`ws.docDiff`、`ws.probeProject`。
// 读文件直接复用 server 包的 S/workspace/read.ts（3.5"读文件复用 S/workspace/read.ts"），和本机一样：
// - 路径在工作区里面（realpath 后核对），`.git` 下面的拒绝；
// - 读文档 O_NOFOLLOW，读前读后核对 dev、ino，`nlink > 1` 的拒绝，有大小上限（7.2）。
// git 用 server 包的 Git，exec 换成助手自己在平台容器里跑探测到的 git（GitRunner.capture），输出收进内存。
// 一次回复 ≤ 1 MiB：超了截断，标"截断了"（doc_diff 的下一页偏移跟着改，偏移按码点数）。
// 本机回来还会按本机的规则复查一遍（7.3），这里的检查不是唯一的一道。
import { Buffer } from "node:buffer";
import { realpath, stat } from "node:fs/promises";
import { posix } from "node:path";
import { Git, GitError } from "@opendots/server/git/git";
import type { Exec } from "@opendots/server/git/exec";
import { createLocalHost } from "@opendots/server/host/local";
import { docDiff, type ReadResult, workspaceRead } from "@opendots/server/workspace/read";
import type { InstanceLayout } from "../proc/layout.ts";
import { type Handler, type HandlerContext, OpError } from "../protocol/rpc.ts";
import {
  FS_ERROR,
  isCanonicalPosixPath,
  type Op,
  WS_READ_MAX_TEXT_JSON_BYTES,
  type WsDocDiffParams,
  type WsProbeProjectResult,
  type WsReadParams,
  type WsReadResult,
} from "../protocol/schema.ts";
import type { GitRunner } from "./git.ts";

export interface WsOpsOptions {
  layout: InstanceLayout;
  /** 握手以后才有（平台 git 要用进程管理的后端）。 */
  runner: () => GitRunner | null;
  /** 服务器上平台自己的环境（git 只从里面挑白名单变量，minimalGitEnv）。默认助手自己的 process.env。 */
  env?: Readonly<Record<string, string | undefined>>;
}

/** 一个字符 JSON 转义以后的 UTF-8 字节数。 */
function jsonBytes(ch: string): number {
  return Buffer.byteLength(JSON.stringify(ch), "utf8") - 2;
}

/**
 * 按 JSON 转义以后的字节数截断（7.2"一次回复 ≤ 1 MiB"），按码点截，不切开一个字符。
 * 没超返回 kept=null；超了返回留下的码点数。
 */
export function capReplyText(text: string, maxJsonBytes = WS_READ_MAX_TEXT_JSON_BYTES): { text: string; kept: number | null } {
  if (Buffer.byteLength(JSON.stringify(text), "utf8") - 2 <= maxJsonBytes) return { text, kept: null };
  let bytes = 0;
  let kept = 0;
  let out = "";
  for (const ch of text) {
    const b = jsonBytes(ch);
    if (bytes + b > maxJsonBytes) break;
    bytes += b;
    kept++;
    out += ch;
  }
  return { text: out, kept };
}

/** S/workspace/read.ts 的结果 → 协议里的结果（超了 1 MiB 截断）。offset 是 doc_diff 这一页的起点（码点）。 */
export function toWsResult(r: ReadResult, offset: number | null): WsReadResult {
  if (r.kind === "error") return { kind: "error", code: r.code, message: r.message.slice(0, 4096) };
  const c = capReplyText(r.text);
  const docPath = r.docPath ?? null;
  if (c.kept === null) return { kind: "ok", text: r.text, truncated: r.truncated, nextOffset: r.nextOffset, docPath };
  // 截断了：doc_diff 的下一页从截断的地方接着读；别的操作只标截断了
  return { kind: "ok", text: c.text, truncated: true, nextOffset: offset === null ? null : offset + c.kept, docPath };
}

export class WsOps {
  private readonly o: WsOpsOptions;

  constructor(o: WsOpsOptions) {
    this.o = o;
  }

  handlers(): Partial<Record<Op, Handler>> {
    return {
      "ws.read": async (raw, ctx) => {
        const p = raw as WsReadParams;
        const git = this.git(p.git, ctx);
        const r = await workspaceRead({ git, workspacePath: p.workspacePath, docRules: p.docRules, params: p.params });
        return toWsResult(r, null);
      },
      "ws.docDiff": async (raw, ctx) => {
        const p = raw as WsDocDiffParams;
        const git = this.git(p.git, ctx);
        const r = await docDiff({ git, workspacePath: p.workspacePath, startCommit: p.startCommit, path: p.path, docRules: p.docRules, offset: p.offset });
        return toWsResult(r, p.offset);
      },
      "ws.probeProject": async (raw, ctx) => {
        const p = raw as { git: string; path: string };
        return this.probeProject(this.git(p.git, ctx), p.path);
      },
    };
  }

  /** 这次请求用的 Git：exec 是助手自己跑的平台 git（只认探测到的 git，3.6），本机取消了就杀掉。 */
  private git(binary: string, ctx: HandlerContext): Git {
    const runner = this.o.runner();
    if (runner === null) throw new OpError(FS_ERROR.closing, "助手还没准备好平台 git");
    const exec: Exec = runner.capture(ctx.signal);
    const L = this.o.layout;
    const local = createLocalHost({
      exec,
      env: this.o.env ?? process.env,
      tmpDir: posix.join(L.instanceDir, "tmp"),
      worktreesDir: L.worktreesDir,
      emptyHooksDir: L.emptyHooksDir,
    });
    // 和目录无关的命令（git version）在实例目录里跑，不用助手的当前目录
    const host = { ...local, dirs: { ...local.dirs, neutralCwd: () => L.instanceDir } };
    return new Git({ host, binary });
  }

  /** 登记项目前（2.4）：realpath、是不是目录、是不是 git 仓库、当前分支、git 版本。 */
  private async probeProject(git: Git, path: string): Promise<WsProbeProjectResult> {
    const gitVersion = await git.version().then(
      (v) => v.raw.slice(0, 200),
      (e: unknown) => {
        if (e instanceof GitError) return null;
        throw e;
      },
    );
    const real = await realpath(path).catch(() => null);
    if (real === null || !isCanonicalPosixPath(real)) return { realPath: null, isDir: false, isGitRepo: false, defaultBranch: null, gitVersion };
    const st = await stat(real).catch(() => null);
    if (!st?.isDirectory()) return { realPath: real, isDir: false, isGitRepo: false, defaultBranch: null, gitVersion };
    const repo = git.repo(real);
    // GIT_CEILING_DIRECTORIES 是上一级（minimalGitEnv）：只认这个目录本身是仓库，不往上找
    const top = await repo.out(["rev-parse", "--show-toplevel"]).catch((e: unknown) => {
      if (e instanceof GitError) return "";
      throw e;
    });
    if (!top) return { realPath: real, isDir: true, isGitRepo: false, defaultBranch: null, gitVersion };
    const branch = await repo.out(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch((e: unknown) => {
      if (e instanceof GitError) return "";
      throw e;
    });
    const defaultBranch = branch && !/[\0\r\n]/.test(branch) && branch.length <= 256 ? branch : null;
    return { realPath: real, isDir: true, isGitRepo: true, defaultBranch, gitVersion };
  }
}
