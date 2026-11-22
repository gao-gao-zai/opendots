// SPDX-License-Identifier: GPL-3.0-or-later
// 权威正文保存在事件/读模型中；这里的文件只是交给 Agent 的、可校验的只读输入。
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export const WORKFLOW_INPUT_MAX_BYTES = 4 * 1024 * 1024;

export interface WorkflowInputOwner {
  workflowId: string;
  revision: number;
  artifactId: string;
  contentHash: string;
}

export class WorkflowInputError extends Error {
  readonly kind: "missing" | "invalid";
  constructor(kind: "missing" | "invalid", message: string) {
    super(message);
    this.kind = kind;
    this.name = "WorkflowInputError";
  }
}

export function workflowContentHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function workflowInputPaths(dataDir: string, owner: WorkflowInputOwner) {
  if (!owner.workflowId || !owner.artifactId || owner.workflowId.length > 500 || owner.artifactId.length > 500 || !Number.isSafeInteger(owner.revision) || owner.revision < 1 || !/^[a-f0-9]{64}$/.test(owner.contentHash)) throw new WorkflowInputError("invalid", "工作流输入标识或摘要无效");
  const inputsRoot = join(resolve(dataDir), "workflow-inputs");
  const workflowRoot = join(inputsRoot, workflowContentHash(owner.workflowId));
  const revisionRoot = join(workflowRoot, `r${owner.revision}`);
  const root = join(revisionRoot, workflowContentHash(owner.artifactId));
  return { inputsRoot, workflowRoot, revisionRoot, root, ownerFile: join(root, "owner.json"), file: join(root, "design.md") };
}

async function stat(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

async function directory(path: string, create = false): Promise<void> {
  const parent = dirname(path);
  if (parent !== path) await directory(parent);
  let found = await stat(path);
  if (!found && create) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    found = await stat(path);
  }
  if (!found) throw new WorkflowInputError("missing", "工作流输入目录不存在");
  if (!found.isDirectory() || found.isSymbolicLink()) throw new WorkflowInputError("invalid", "工作流输入路径拒绝符号链接或 junction");
}

async function ordinaryFile(path: string, maxBytes: number): Promise<Buffer> {
  const before = await stat(path);
  if (!before) throw new WorkflowInputError("missing", "工作流输入文件不存在");
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) throw new WorkflowInputError("invalid", "工作流输入不是有效的普通文件");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = await file.stat();
    if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev || current.size > maxBytes) throw new WorkflowInputError("invalid", "读取时工作流输入文件发生变化");
    const text = await file.readFile();
    if (text.length > maxBytes) throw new WorkflowInputError("invalid", "工作流输入超过大小限制");
    return text;
  } finally { await file.close(); }
}

function assertOwner(text: Buffer, expected: WorkflowInputOwner): void {
  let actual: unknown;
  try { actual = JSON.parse(text.toString("utf8")); }
  catch { throw new WorkflowInputError("invalid", "工作流输入归属标记损坏"); }
  const value = actual as Partial<WorkflowInputOwner> & { version?: unknown } | null;
  if (!value || value.version !== 1 || value.workflowId !== expected.workflowId || value.revision !== expected.revision || value.artifactId !== expected.artifactId || value.contentHash !== expected.contentHash) throw new WorkflowInputError("invalid", "工作流输入归属、修订或摘要不符");
}

async function publish(path: string, body: string): Promise<void> {
  const temporary = join(dirname(path), `.input-${randomUUID()}.tmp`);
  const file = await open(temporary, "wx", 0o400);
  try { await file.writeFile(body, "utf8"); await file.sync(); }
  finally { await file.close(); }
  try { await link(temporary, path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  finally { await unlink(temporary); }
}

/** 校验所有父目录、归属和正文摘要；绝不跟随链接读取任意用户文件。 */
export async function validateWorkflowInput(dataDir: string, owner: WorkflowInputOwner) {
  const paths = workflowInputPaths(dataDir, owner);
  await directory(paths.root);
  assertOwner(await ordinaryFile(paths.ownerFile, 4096), owner);
  const bytes = await ordinaryFile(paths.file, WORKFLOW_INPUT_MAX_BYTES);
  if (createHash("sha256").update(bytes).digest("hex") !== owner.contentHash) throw new WorkflowInputError("invalid", "工作流设计文件摘要不符，未继续执行");
  return { ...paths, body: bytes.toString("utf8") };
}

/** 缺失的派生输入可从权威正文重建；已有内容必须完全一致，不能覆盖文件来掩盖篡改。 */
export async function materializeWorkflowInput(dataDir: string, owner: WorkflowInputOwner, body: string) {
  if (Buffer.byteLength(body, "utf8") > WORKFLOW_INPUT_MAX_BYTES || workflowContentHash(body) !== owner.contentHash) throw new WorkflowInputError("invalid", "工作流权威正文超过限制或摘要不符");
  const paths = workflowInputPaths(dataDir, owner);
  await directory(resolve(dataDir));
  for (const path of [paths.inputsRoot, paths.workflowRoot, paths.revisionRoot, paths.root]) await directory(path, true);
  if (!(await stat(paths.ownerFile))) await publish(paths.ownerFile, JSON.stringify({ version: 1, ...owner }));
  assertOwner(await ordinaryFile(paths.ownerFile, 4096), owner);
  if (!(await stat(paths.file))) await publish(paths.file, body);
  return validateWorkflowInput(dataDir, owner);
}

/** reportFile 来自真实轮次；只允许对应 Agent 的 reports 子目录，不接受任意磁盘路径。 */
export async function readWorkflowReport(reportsDir: string, agentId: string, file: string): Promise<string> {
  const expectedDir = join(resolve(reportsDir), agentId.replace(/[^A-Za-z0-9._-]/g, "_"));
  if (dirname(expectedDir) !== resolve(reportsDir) || dirname(resolve(file)) !== expectedDir || !/^g[0-9]+-[A-Za-z0-9._-]+\.md$/.test(basename(file))) throw new WorkflowInputError("invalid", "工作流报告路径不属于来源 Agent");
  await directory(expectedDir);
  return (await ordinaryFile(file, WORKFLOW_INPUT_MAX_BYTES)).toString("utf8");
}
