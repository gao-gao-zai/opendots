// SPDX-License-Identifier: GPL-3.0-or-later
import { chmod, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { materializeWorkflowInput, validateWorkflowInput, workflowContentHash, workflowInputPaths } from "./artifact-files.ts";
import { purgeLeak } from "../secrets/purge.ts";
import { openDatabase } from "../db/database.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "od-workflow-input-")); roots.push(root);
  const body = "# 设计\n\n只读项目调查与来源。\n";
  const owner = { workflowId: "wf_one", revision: 1, artifactId: "artifact_design", contentHash: workflowContentHash(body) };
  return { root, body, owner };
}

describe("工作流不可变输入", () => {
  it("派生路径不包含任意ID文本，重复发布幂等，正文和归属均需验证", async () => {
    const t = await setup(); t.owner.workflowId = "../../outside";
    const first = await materializeWorkflowInput(t.root, t.owner, t.body);
    expect(first.root.startsWith(join(t.root, "workflow-inputs", "/"))).toBe(true);
    expect(first.root).not.toContain("outside");
    expect((await materializeWorkflowInput(t.root, t.owner, t.body)).file).toBe(first.file);
    expect((await validateWorkflowInput(t.root, t.owner)).body).toBe(t.body);
    await expect(materializeWorkflowInput(t.root, t.owner, "changed")).rejects.toThrow("摘要不符");
    expect(await readFile(first.file, "utf8")).toBe(t.body);
  });

  it("已有正文被改时拒绝，不能用重建覆盖掩盖篡改", async () => {
    const t = await setup(); const paths = await materializeWorkflowInput(t.root, t.owner, t.body);
    await chmod(paths.file, 0o600); await writeFile(paths.file, "tampered");
    await expect(materializeWorkflowInput(t.root, t.owner, t.body)).rejects.toThrow("摘要不符");
    expect(await readFile(paths.file, "utf8")).toBe("tampered");
  });

  it("归属或修订不符时拒绝，不覆盖标记", async () => {
    const t = await setup(); const paths = await materializeWorkflowInput(t.root, t.owner, t.body);
    await chmod(paths.ownerFile, 0o600); await writeFile(paths.ownerFile, JSON.stringify({ version: 1, ...t.owner, revision: 2 }));
    await expect(materializeWorkflowInput(t.root, t.owner, t.body)).rejects.toThrow("归属、修订或摘要不符");
  });

  it("拒绝父路径和正文文件的符号链接，不读写链接目标", async () => {
    const t = await setup(); const outside = await mkdtemp(join(tmpdir(), "od-workflow-outside-")); roots.push(outside);
    await symlink(outside, join(t.root, "workflow-inputs"), "dir");
    await expect(materializeWorkflowInput(t.root, t.owner, t.body)).rejects.toThrow("拒绝符号链接");
    await unlink(join(t.root, "workflow-inputs"));
    const paths = await materializeWorkflowInput(t.root, t.owner, t.body);
    const target = join(outside, "user.md"); await writeFile(target, "keep");
    await unlink(paths.file); await symlink(target, paths.file);
    await expect(materializeWorkflowInput(t.root, t.owner, t.body)).rejects.toThrow("普通文件");
    expect(await readFile(target, "utf8")).toBe("keep");
  });

  it("准备中断留下归属但缺正文时，可由权威正文完成同一份输入", async () => {
    const t = await setup(); const paths = await materializeWorkflowInput(t.root, t.owner, t.body);
    await unlink(paths.file);
    await expect(validateWorkflowInput(t.root, t.owner)).rejects.toMatchObject({ kind: "missing" });
    expect((await materializeWorkflowInput(t.root, t.owner, t.body)).body).toBe(t.body);
    expect(workflowInputPaths(t.root, t.owner).file).toBe(paths.file);
  });

  it("清泄露擦除只读派生文件，保留旧摘要失配，重试不能无声覆盖后续跑", async () => {
    const t = await setup(); const body = "设计中的 leaked-value-ZZZZ";
    t.owner.contentHash = workflowContentHash(body);
    const paths = await materializeWorkflowInput(t.root, t.owner, body);
    const originalMode = (await stat(paths.file)).mode & 0o777;
    const db = openDatabase(":memory:");
    try {
      const result = purgeLeak(db, { reveal: () => null, values: () => [] }, { outputsDir: join(t.root, "outputs"), reportsDir: join(t.root, "reports"), workflowInputsDir: join(t.root, "workflow-inputs") }, { values: ["leaked-value-ZZZZ"], secretNames: [] });
      expect(result.rewrittenFiles).toBe(1);
      expect((await stat(paths.file)).mode & 0o777).toBe(originalMode);
      expect(await readFile(paths.file, "utf8")).not.toContain("leaked-value-ZZZZ");
      await expect(validateWorkflowInput(t.root, t.owner)).rejects.toThrow("摘要不符");
      await expect(materializeWorkflowInput(t.root, t.owner, body)).rejects.toThrow("摘要不符");
      expect(await readFile(paths.file, "utf8")).not.toContain("leaked-value-ZZZZ");
    } finally { db.close(); }
  });
});
