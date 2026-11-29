// SPDX-License-Identifier: GPL-3.0-or-later
// 电脑任务的工作文件独立于私密会话状态；环境代数和进程代数分开，清理只能操作指定的旧环境。
// 里程碑 7（m7-spec 11.2）：路径函数收 pathApi 和根目录。本机的根是数据目录、用本机的 path；服务器上的根是
// clients/<实例编号>/、用 path.posix，由助手的 hostEnv.*（packages/remote-helper/src/hostenv.ts）在服务器上照同样的
// lstat 逐层核对。本机的监工、动作、网页对服务器上的电脑任务一律走 RemoteHostEnvironments，不调这里的 fs 函数（12.4 第 4 条）。
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import * as nodePath from "node:path";
import { tmpName } from "../runtime/tmp.ts";

/** 用到的那几个路径函数：本机是 node:path，服务器上是 node:path/posix。 */
export type HostPathApi = Pick<typeof nodePath, "join" | "dirname" | "resolve">;

export class HostEnvironmentError extends Error {
  readonly kind: "missing" | "invalid";
  readonly incompleteMarker: boolean;
  constructor(kind: "missing" | "invalid", message: string, incompleteMarker = false) {
    super(message);
    this.kind = kind;
    this.incompleteMarker = incompleteMarker;
    this.name = "HostEnvironmentError";
  }
}

/** 电脑任务环境的几个路径。 */
export interface HostEnvironmentPaths {
  agentRoot: string;
  root: string;
  cwd: string;
  outputDir: string;
  tmpDir: string;
  ownerFile: string;
}

/** 电脑任务环境的现状（网页的"电脑任务环境"视图）。 */
export type HostEnvironmentInspection = HostEnvironmentPaths & {
  environmentGeneration: number;
  state: "ready" | "missing" | "invalid";
  bytes: number | null;
  error: string | null;
};

/**
 * 服务器上的电脑任务环境（m7-spec 11.2、3.6 的 hostEnv.*）：经助手在服务器上做和本机一样的 lstat 逐层核对。
 * 连不上抛 MachineUnavailableError（执行器重排、不算尝试次数，4.8）；目录丢了、不对抛 HostEnvironmentError（照本机）。
 * 实现在 S/remote/host-env.ts。
 */
export interface RemoteHostEnvironments {
  prepare(machineId: string, agentId: string, environmentGeneration: number): Promise<HostEnvironmentPaths>;
  validate(machineId: string, agentId: string, environmentGeneration: number): Promise<HostEnvironmentPaths>;
  clean(machineId: string, agentId: string, environmentGeneration: number): Promise<void>;
  inspect(machineId: string, agentId: string, environmentGeneration: number): Promise<HostEnvironmentInspection>;
  /** 给电脑任务的说明里写的 Node（11.2）：服务器上选中的那个；还没探测过抛 MachineUnavailableError。 */
  nodePath(machineId: string): string;
}

/**
 * `<根>/host-work/<短哈希>/env-N/{work,output,tmp}`。根：本机是数据目录；服务器上是 `clients/<实例编号>/`（m7-spec 3.4），
 * 那时 pathApi 给 node:path/posix（本机算服务器上的路径不能用本机的 path，Windows 上会拼出反斜杠）。
 */
export function hostEnvironmentPaths(root: string, agentId: string, environmentGeneration: number, pathApi: HostPathApi = nodePath): HostEnvironmentPaths {
  if (!agentId || !Number.isSafeInteger(environmentGeneration) || environmentGeneration < 1) throw new HostEnvironmentError("invalid", "电脑任务环境编号无效");
  const { join, resolve } = pathApi;
  const agentRoot = join(resolve(root), "host-work", tmpName(agentId));
  const envRoot = join(agentRoot, `env-${environmentGeneration}`);
  return { agentRoot, root: envRoot, cwd: join(envRoot, "work"), outputDir: join(envRoot, "output"), tmpDir: join(envRoot, "tmp"), ownerFile: join(envRoot, "owner.json") };
}

async function stat(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

/** 每一层都用 lstat；Windows junction 同样会被 isSymbolicLink 拒绝。 */
async function directory(path: string, P: HostPathApi, create = false): Promise<void> {
  const parent = P.dirname(path);
  if (parent !== path) await directory(parent, P);
  let found = await stat(path);
  if (!found && create) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    found = await stat(path);
  }
  if (!found) throw new HostEnvironmentError("missing", `电脑任务工作目录丢失：${path}`);
  if (!found.isDirectory() || found.isSymbolicLink()) throw new HostEnvironmentError("invalid", `电脑任务路径不是普通目录（拒绝符号链接或 junction）：${path}`);
}

async function owner(path: string): Promise<{ version: number; agentId: string; environmentGeneration: number }> {
  const found = await stat(path);
  if (!found || !found.isFile() || found.isSymbolicLink() || found.size > 4096) throw new HostEnvironmentError("invalid", `电脑任务目录归属标记无效：${path}`);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await file.stat();
    if (!current.isFile() || current.ino !== found.ino || current.dev !== found.dev || current.size > 4096) throw new Error("owner changed");
    return JSON.parse(await file.readFile("utf8"));
  } catch (error) { throw new HostEnvironmentError("invalid", `电脑任务目录归属标记损坏：${path}`, error instanceof SyntaxError); }
  finally { await file.close(); }
}

function assertOwner(value: Awaited<ReturnType<typeof owner>>, agentId: string, generation: number): void {
  if (!value || value.version !== 1 || value.agentId !== agentId || value.environmentGeneration !== generation) throw new HostEnvironmentError("invalid", "电脑任务目录归属或环境代数不一致");
}

async function validateUnpublished(root: string, agentId: string, generation: number, P: HostPathApi): Promise<void> {
  for (const name of await readdir(root)) {
    if (!/^\.owner-[0-9a-f-]+\.tmp$/.test(name)) throw new HostEnvironmentError("invalid", "电脑任务目录已有文件却缺少归属标记");
    const path = P.join(root, name);
    try { assertOwner(await owner(path), agentId, generation); }
    catch (error) {
      // 尚未 link 到 owner.json 的临时标记可能在写入中崩溃；没有工作文件的空环境可丢掉这个残片。
      if (error instanceof HostEnvironmentError && error.incompleteMarker) await unlink(path);
      else throw error;
    }
  }
}

async function agentDirectory(dataDir: string, agentId: string, generation: number, create: boolean, P: HostPathApi) {
  const paths = hostEnvironmentPaths(dataDir, agentId, generation, P);
  await directory(P.resolve(dataDir), P);
  await directory(P.dirname(paths.agentRoot), P, create);
  await directory(paths.agentRoot, P, create);
  // 短哈希碰撞不能让不同 Agent 共享父目录。空的未完成目录可安全重试准备。
  for (const name of await readdir(paths.agentRoot)) {
    if (!/^env-[1-9][0-9]*$/.test(name)) throw new HostEnvironmentError("invalid", "电脑任务目录包含无法识别的环境");
    const env = P.join(paths.agentRoot, name);
    await directory(env, P);
    const marker = P.join(env, "owner.json");
    if (await stat(marker)) assertOwner(await owner(marker), agentId, Number(name.slice(4)));
    else if (name !== `env-${generation}`) throw new HostEnvironmentError("invalid", "电脑任务旧环境缺少归属标记");
  }
  return paths;
}

export async function prepareHostEnvironment(dataDir: string, agentId: string, generation: number, P: HostPathApi = nodePath): Promise<HostEnvironmentPaths> {
  const paths = await agentDirectory(dataDir, agentId, generation, true, P);
  await directory(paths.root, P, true);
  const expected = { version: 1, agentId, environmentGeneration: generation };
  if (await stat(paths.ownerFile)) assertOwner(await owner(paths.ownerFile), agentId, generation);
  else {
    // 只接管全新目录，或本次准备崩溃留下、尚未发布的原子标记文件。
    await validateUnpublished(paths.root, agentId, generation, P);
    const temporary = P.join(paths.root, `.owner-${randomUUID()}.tmp`);
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(expected)); await file.sync(); }
    finally { await file.close(); }
    try { await link(temporary, paths.ownerFile); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { await unlink(temporary); }
    assertOwner(await owner(paths.ownerFile), agentId, generation);
  }
  await directory(paths.cwd, P, true);
  await directory(paths.outputDir, P, true);
  await directory(paths.tmpDir, P, true);
  return paths;
}

export async function validateHostEnvironment(dataDir: string, agentId: string, generation: number, P: HostPathApi = nodePath): Promise<HostEnvironmentPaths> {
  const paths = await agentDirectory(dataDir, agentId, generation, false, P);
  await directory(paths.root, P);
  assertOwner(await owner(paths.ownerFile), agentId, generation);
  await directory(paths.cwd, P);
  await directory(paths.outputDir, P);
  await directory(paths.tmpDir, P);
  return paths;
}

async function treeBytes(path: string, P: HostPathApi): Promise<number> {
  const found = await stat(path);
  if (!found) return 0;
  if (found.isSymbolicLink()) throw new HostEnvironmentError("invalid", `电脑任务目录包含符号链接或 junction，未跟随：${path}`);
  // socket/FIFO 等残留只计目录项大小，清理时 unlink，不打开或读取其内容。
  if (!found.isDirectory()) return found.size;
  let bytes = 0;
  for (const child of await readdir(path)) bytes += await treeBytes(P.join(path, child), P);
  return bytes;
}

export async function cleanHostEnvironment(dataDir: string, agentId: string, generation: number, P: HostPathApi = nodePath): Promise<void> {
  const paths = hostEnvironmentPaths(dataDir, agentId, generation, P);
  try { await agentDirectory(dataDir, agentId, generation, false, P); }
  catch (error) { if (error instanceof HostEnvironmentError && error.kind === "missing") return; throw error; }
  if (!(await stat(paths.root))) return; // 清理在删除后、结果写回前崩溃：同代重试幂等。
  await directory(paths.root, P);
  if (await stat(paths.ownerFile)) assertOwner(await owner(paths.ownerFile), agentId, generation);
  else await validateUnpublished(paths.root, agentId, generation, P);
  await treeBytes(paths.root, P); // 先验证整棵树，不能部分删除后才发现危险链接。
  for (const name of await readdir(paths.root)) if (name !== "owner.json") await rm(P.join(paths.root, name), { recursive: true, force: false });
  // 标记最后删除；中途崩溃仍能验证原归属。删标记后崩溃只留下空目录，也能幂等收尾。
  await unlink(paths.ownerFile).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  await rmdir(paths.root);
}

export async function inspectHostEnvironment(dataDir: string, agentId: string, generation: number, P: HostPathApi = nodePath): Promise<HostEnvironmentInspection> {
  const paths = hostEnvironmentPaths(dataDir, agentId, generation, P);
  try {
    await validateHostEnvironment(dataDir, agentId, generation, P);
    return { ...paths, environmentGeneration: generation, state: "ready" as const, bytes: await treeBytes(paths.root, P), error: null };
  } catch (error) {
    return { ...paths, environmentGeneration: generation, state: error instanceof HostEnvironmentError && error.kind === "missing" ? "missing" as const : "invalid" as const, bytes: null, error: error instanceof Error ? error.message : String(error) };
  }
}
