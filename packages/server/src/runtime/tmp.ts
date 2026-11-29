// SPDX-License-Identifier: GPL-3.0-or-later
// 私有临时目录（D-170）：工作区可写的 Agent、每条检查或初始化命令各有一个，作为 TMPDIR，
// 沙箱里 /tmp 改为只读。放在数据目录的 tmp/ 下：agents/<名字>、runs/<名字>。
// 名字是编号的短哈希：路径要短，很多工具在 $TMPDIR 下建 Unix 套接字，路径超过 108 字节就建不了
// （比如 Chromium 的 SingletonSocket）；哈希也天然只含安全字符，拼不出数据目录以外的路径。
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AgentPreset } from "@opendots/contracts";

/** 编号对应的目录名：sha256 的前 12 个十六进制字符。 */
export function tmpName(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

/** 这个 Agent 要不要私有临时目录：只给工作区可写的，Windows 先不变（D-170 第 4 点）。 */
export function agentTmpDir(tmpRoot: string, platform: NodeJS.Platform, agentId: string, preset: AgentPreset): string | null {
  if (platform === "win32" || preset !== "workspace_write") return null;
  return join(tmpRoot, "agents", tmpName(agentId));
}

/**
 * 一条检查或初始化命令的私有临时目录。Windows 上不用（返回 null）。
 * 服务器上（m7-spec 6.6）看服务器的平台、用服务器的路径规则（pathApi 传 path.posix），不看本机。
 */
export function runTmpDir(tmpRoot: string, platform: NodeJS.Platform, runId: string, index: number, pathApi: { join: (...p: string[]) => string } = { join }): string | null {
  if (platform === "win32") return null;
  return pathApi.join(tmpRoot, "runs", tmpName(`${runId}#${index}`));
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** 把目录树里的目录都改成自己可读写可进入（不跟随符号链接），删除被命令改成只读的目录时要先这样做。 */
async function makeWritable(dir: string): Promise<void> {
  const st = await lstat(dir).catch(() => null);
  if (!st?.isDirectory()) return;
  await chmod(dir, 0o700).catch(() => {});
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) await makeWritable(join(dir, name));
}

/**
 * 删掉整个目录，不存在也不报错。命令可能在里面建了只读的目录（`chmod 555`、Go 的模块缓存等），
 * 不是 root 时直接删会因为权限失败：先把目录改成可写再删一次。
 */
export async function removeDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw e;
    await makeWritable(dir);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * 启动时清掉残留（D-170 第 2 点）：上次没跑完的检查和初始化的临时目录全部删掉；
 * Agent 的临时目录只留还可能接着用的（keepAgentIds 里的）。在任何 Agent、检查启动之前调用。
 * 一项删不掉不影响别的，删不掉的都交给 onError。
 */
export async function cleanupTmpOnStart(
  tmpRoot: string,
  keepAgentIds: Iterable<string>,
  onError: (dir: string, error: unknown) => void = () => {},
): Promise<void> {
  const runs = join(tmpRoot, "runs");
  await removeDir(runs).catch((e: unknown) => onError(runs, e));
  const keep = new Set([...keepAgentIds].map(tmpName));
  let names: string[] = [];
  try {
    names = await readdir(join(tmpRoot, "agents"));
  } catch {
    return;
  }
  for (const name of names) {
    if (keep.has(name)) continue;
    const dir = join(tmpRoot, "agents", name);
    await removeDir(dir).catch((e: unknown) => onError(dir, e));
  }
}
