// SPDX-License-Identifier: GPL-3.0-or-later
// m7-spec 7.4：readTextFile 只读本机数据目录下的 outputs/、reports/、info/。
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataFileReader } from "./data-files.ts";

let base: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "od-datafiles-")));
  for (const d of ["data/outputs/agt", "data/reports", "data/info/t1", "data/memory", "elsewhere"]) await mkdir(path.join(base, d), { recursive: true });
  await writeFile(path.join(base, "data/outputs/agt/i.log"), "输出");
  await writeFile(path.join(base, "data/reports/r.md"), "汇报");
  await writeFile(path.join(base, "data/info/t1/result.md"), "结果");
  await writeFile(path.join(base, "data/memory/secret.md"), "记忆");
  await writeFile(path.join(base, "elsewhere/x.txt"), "别处");
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const reader = () => createDataFileReader(["outputs", "reports", "info"].map((d) => path.join(base, "data", d)));

describe("createDataFileReader", () => {
  it("三个目录下面的文件照常读", async () => {
    const read = reader();
    expect(await read(path.join(base, "data/outputs/agt/i.log"))).toBe("输出");
    expect(await read(path.join(base, "data/reports/r.md"))).toBe("汇报");
    expect(await read(path.join(base, "data/info/t1/result.md"))).toBe("结果");
  });

  it("别处、数据目录里别的目录、相对路径、.. 跳出、目录本身都拒绝", async () => {
    const read = reader();
    for (const p of [
      path.join(base, "elsewhere/x.txt"),
      path.join(base, "data/memory/secret.md"),
      "data/reports/r.md",
      path.join(base, "data/reports/../memory/secret.md"),
      path.join(base, "data/reports"),
      "/srv/remote/outputs/x.log",
    ]) {
      await expect(read(p)).rejects.toMatchObject({ code: "EACCES" });
    }
  });

  it("经符号链接跳出去的拒绝；不存在的报 ENOENT", async () => {
    await symlink(path.join(base, "elsewhere/x.txt"), path.join(base, "data/outputs/agt/link.log"));
    const read = reader();
    await expect(read(path.join(base, "data/outputs/agt/link.log"))).rejects.toMatchObject({ code: "EACCES" });
    await expect(read(path.join(base, "data/outputs/agt/none.log"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
