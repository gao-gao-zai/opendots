// SPDX-License-Identifier: GPL-3.0-or-later
// 电脑任务的工作文件独立于私密会话状态；环境代数和进程代数分开，清理只能操作指定的旧环境。
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { tmpName } from "../runtime/tmp.ts";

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

export function hostEnvironmentPaths(dataDir: string, agentId: string, environmentGeneration: number) {
  if (!agentId || !Number.isSafeInteger(environmentGeneration) || environmentGeneration < 1) throw new HostEnvironmentError("invalid", "电脑任务环境编号无效");
  const agentRoot = join(resolve(dataDir), "host-work", tmpName(agentId));
  const root = join(agentRoot, `env-${environmentGeneration}`);
  return { agentRoot, root, cwd: join(root, "work"), outputDir: join(root, "output"), tmpDir: join(root, "tmp"), ownerFile: join(root, "owner.json") };
}

async function stat(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

/** 每一层都用 lstat；Windows junction 同样会被 isSymbolicLink 拒绝。 */
async function directory(path: string, create = false): Promise<void> {
  const parent = dirname(path);
  if (parent !== path) await directory(parent);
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

async function validateUnpublished(root: string, agentId: string, generation: number): Promise<void> {
  for (const name of await readdir(root)) {
    if (!/^\.owner-[0-9a-f-]+\.tmp$/.test(name)) throw new HostEnvironmentError("invalid", "电脑任务目录已有文件却缺少归属标记");
    const path = join(root, name);
    try { assertOwner(await owner(path), agentId, generation); }
    catch (error) {
      // 尚未 link 到 owner.json 的临时标记可能在写入中崩溃；没有工作文件的空环境可丢掉这个残片。
      if (error instanceof HostEnvironmentError && error.incompleteMarker) await unlink(path);
      else throw error;
    }
  }
}

async function agentDirectory(dataDir: string, agentId: string, generation: number, create: boolean) {
  const paths = hostEnvironmentPaths(dataDir, agentId, generation);
  await directory(resolve(dataDir));
  await directory(dirname(paths.agentRoot), create);
  await directory(paths.agentRoot, create);
  // 短哈希碰撞不能让不同 Agent 共享父目录。空的未完成目录可安全重试准备。
  for (const name of await readdir(paths.agentRoot)) {
    if (!/^env-[1-9][0-9]*$/.test(name)) throw new HostEnvironmentError("invalid", "电脑任务目录包含无法识别的环境");
    const env = join(paths.agentRoot, name);
    await directory(env);
    const marker = join(env, "owner.json");
    if (await stat(marker)) assertOwner(await owner(marker), agentId, Number(name.slice(4)));
    else if (name !== `env-${generation}`) throw new HostEnvironmentError("invalid", "电脑任务旧环境缺少归属标记");
  }
  return paths;
}

export async function prepareHostEnvironment(dataDir: string, agentId: string, generation: number) {
  const paths = await agentDirectory(dataDir, agentId, generation, true);
  await directory(paths.root, true);
  const expected = { version: 1, agentId, environmentGeneration: generation };
  if (await stat(paths.ownerFile)) assertOwner(await owner(paths.ownerFile), agentId, generation);
  else {
    // 只接管全新目录，或本次准备崩溃留下、尚未发布的原子标记文件。
    await validateUnpublished(paths.root, agentId, generation);
    const temporary = join(paths.root, `.owner-${randomUUID()}.tmp`);
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(expected)); await file.sync(); }
    finally { await file.close(); }
    try { await link(temporary, paths.ownerFile); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { await unlink(temporary); }
    assertOwner(await owner(paths.ownerFile), agentId, generation);
  }
  await directory(paths.cwd, true);
  await directory(paths.outputDir, true);
  await directory(paths.tmpDir, true);
  return paths;
}

export async function validateHostEnvironment(dataDir: string, agentId: string, generation: number) {
  const paths = await agentDirectory(dataDir, agentId, generation, false);
  await directory(paths.root);
  assertOwner(await owner(paths.ownerFile), agentId, generation);
  await directory(paths.cwd);
  await directory(paths.outputDir);
  await directory(paths.tmpDir);
  return paths;
}

async function treeBytes(path: string): Promise<number> {
  const found = await stat(path);
  if (!found) return 0;
  if (found.isSymbolicLink()) throw new HostEnvironmentError("invalid", `电脑任务目录包含符号链接或 junction，未跟随：${path}`);
  // socket/FIFO 等残留只计目录项大小，清理时 unlink，不打开或读取其内容。
  if (!found.isDirectory()) return found.size;
  let bytes = 0;
  for (const child of await readdir(path)) bytes += await treeBytes(join(path, child));
  return bytes;
}

export async function cleanHostEnvironment(dataDir: string, agentId: string, generation: number): Promise<void> {
  const paths = hostEnvironmentPaths(dataDir, agentId, generation);
  try { await agentDirectory(dataDir, agentId, generation, false); }
  catch (error) { if (error instanceof HostEnvironmentError && error.kind === "missing") return; throw error; }
  if (!(await stat(paths.root))) return; // 清理在删除后、结果写回前崩溃：同代重试幂等。
  await directory(paths.root);
  if (await stat(paths.ownerFile)) assertOwner(await owner(paths.ownerFile), agentId, generation);
  else await validateUnpublished(paths.root, agentId, generation);
  await treeBytes(paths.root); // 先验证整棵树，不能部分删除后才发现危险链接。
  for (const name of await readdir(paths.root)) if (name !== "owner.json") await rm(join(paths.root, name), { recursive: true, force: false });
  // 标记最后删除；中途崩溃仍能验证原归属。删标记后崩溃只留下空目录，也能幂等收尾。
  await unlink(paths.ownerFile).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  await rmdir(paths.root);
}

export async function inspectHostEnvironment(dataDir: string, agentId: string, generation: number) {
  const paths = hostEnvironmentPaths(dataDir, agentId, generation);
  try {
    await validateHostEnvironment(dataDir, agentId, generation);
    return { ...paths, environmentGeneration: generation, state: "ready" as const, bytes: await treeBytes(paths.root), error: null };
  } catch (error) {
    return { ...paths, environmentGeneration: generation, state: error instanceof HostEnvironmentError && error.kind === "missing" ? "missing" as const : "invalid" as const, bytes: null, error: error instanceof Error ? error.message : String(error) };
  }
}
