// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的文件布局（m7-spec 3.4）：`~/.opendots-remote/clients/<实例编号>/` 下面助手管的几样。
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { INSTANCE_ID_RE } from "../protocol/constants.ts";
import { isCanonicalPosixPath } from "../protocol/schema.ts";

export interface InstanceLayout {
  /** `~/.opendots-remote`。 */
  root: string;
  instanceId: string;
  /** `clients/<实例编号>/`。助手的写操作只许在这下面。 */
  instanceDir: string;
  /** `runs/`：运行记录（4.2）。 */
  runsDir: string;
  /** 单实例锁（4.4）。 */
  lockFile: string;
  pidFile: string;
  /** 实例编号、机器身份、第一次连上的时间（4.4 核对用）。 */
  instanceFile: string;
  /** `tmp/agents/`、`tmp/runs/`（`fs.pruneTmp`，D-170）。 */
  tmpAgents: string;
  tmpRuns: string;
  /** 平台 git 的 `core.hooksPath`（空目录，6.1）。 */
  emptyHooksDir: string;
  /** OpenDots 建的 worktree（6.2）。 */
  worktreesDir: string;
}

export function instanceLayout(root: string, instanceId: string): InstanceLayout {
  if (!isCanonicalPosixPath(root) || root === "/") throw new Error(`助手的根目录不合格：${root}`);
  if (!INSTANCE_ID_RE.test(instanceId)) throw new Error("实例编号不合格");
  const instanceDir = posix.join(root, "clients", instanceId);
  return {
    root,
    instanceId,
    instanceDir,
    runsDir: posix.join(instanceDir, "runs"),
    lockFile: posix.join(instanceDir, "helper.lock"),
    pidFile: posix.join(instanceDir, "helper.pid"),
    instanceFile: posix.join(instanceDir, "instance.json"),
    tmpAgents: posix.join(instanceDir, "tmp", "agents"),
    tmpRuns: posix.join(instanceDir, "tmp", "runs"),
    emptyHooksDir: posix.join(instanceDir, "empty-hooks"),
    worktreesDir: posix.join(instanceDir, "worktrees"),
  };
}

/**
 * 助手文件在 `<根>/bin/<助手版本>/helper.mjs`（3.4），根目录从这里倒推。不在这种位置上返回 null。
 */
export function rootFromHelperPath(self: string): string | null {
  if (!isCanonicalPosixPath(self)) return null;
  const verDir = posix.dirname(self);
  const binDir = posix.dirname(verDir);
  if (posix.basename(binDir) !== "bin" || !/^[0-9a-f]{64}$/.test(posix.basename(verDir))) return null;
  const root = posix.dirname(binDir);
  return root === "/" ? null : root;
}

/**
 * 助手里的实例键（4.1"实例键"）：按实例编号算，scope 名、cgroup 名都带它，开发版、正式版两个实例互不误杀。
 * 带个 r 前缀，和本机按数据目录算的键（S/process/backend.ts 的 instanceKey）分开。
 */
export function helperInstanceKey(instanceId: string): string {
  return `r${createHash("sha256").update(instanceId).digest("hex").slice(0, 8)}`;
}

/** `p` 在 `dir` 下面（不含 `dir` 本身）。两个都得是规范化的绝对路径。 */
export function isInside(dir: string, p: string): boolean {
  return p.startsWith(`${dir}/`);
}

/** clone 的同级临时目录（m7-spec 10.3）：`<目标>.opendots-clone-<16 位十六进制>`。 */
const CLONE_SCRATCH_RE = /^.+\.opendots-clone-[0-9a-f]{16}$/;

/** `p` 是 clone 的同级临时目录的名字（规范化的绝对路径，最后一段带临时目录的标记）。只用在 kind 是 clone 的运行记录上。 */
export function isCloneScratch(p: string): boolean {
  return isCanonicalPosixPath(p) && p !== "/" && CLONE_SCRATCH_RE.test(posix.basename(p));
}
