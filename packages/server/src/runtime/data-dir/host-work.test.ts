// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "node:sqlite";
import { expect, it } from "vitest";
import { prepareHostEnvironment, validateHostEnvironment } from "../../agents/host-environment.ts";
import { openDatabase } from "../../db/database.ts";
import { measureDataDir } from "./check.ts";
import { copyDataDir, copyTotalBytes, verifyCopy } from "./copy.ts";

it("host-work 的工作文件和归属标记纳入空间统计及一致性搬家，目标目录按 ID 重新解析", async () => {
  const root = await mkdtemp(join(tmpdir(), "od-host-move-"));
  const from = join(root, "from");
  const to = join(root, "to");
  await mkdir(from);
  await mkdir(to);
  const db = openDatabase(join(from, "opendots.db"));
  try {
    const source = await prepareHostEnvironment(from, "ag_host", 1);
    await writeFile(join(source.outputDir, "result.csv"), "x,y\n1,2\n");
    const sizes = measureDataDir(from);
    expect(sizes.parts.find((part) => part.name === "host-work")?.bytes).toBeGreaterThan(8);
    const result = await copyDataDir({ from, to, db: db.raw, backup, totalBytes: copyTotalBytes(sizes.parts) });
    await verifyCopy({ from, to, result });
    const moved = await validateHostEnvironment(to, "ag_host", 1);
    expect(await readFile(join(moved.outputDir, "result.csv"), "utf8")).toBe("x,y\n1,2\n");
    expect(moved.cwd).not.toBe(source.cwd);
    expect(await readFile(moved.ownerFile, "utf8")).not.toContain(from);
  } finally { db.close(); await rm(root, { recursive: true, force: true }); }
});
