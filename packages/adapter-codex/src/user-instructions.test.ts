// SPDX-License-Identifier: GPL-3.0-or-later
// 用户级说明文件（m5-spec 2.16，D-314）：AGENTS.override.md 优先，只有空白时退回 AGENTS.md；读不出来的跳过。
// 临时 CODEX_HOME，不碰 ~/.codex。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findCodexUserInstructions } from "./user-instructions.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function home(files: Record<string, string | "dir">): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "od-codex-home-"));
  dirs.push(d);
  for (const [name, body] of Object.entries(files)) {
    if (body === "dir") await mkdir(join(d, name));
    else await writeFile(join(d, name), body);
  }
  return d;
}

describe("findCodexUserInstructions", () => {
  it("两个都没有：null", async () => {
    expect(await findCodexUserInstructions(await home({}))).toBeNull();
  });

  it("CODEX_HOME 不存在：null，不报错", async () => {
    expect(await findCodexUserInstructions(join(tmpdir(), "od-no-such-codex-home-xyz"))).toBeNull();
  });

  it("只有 AGENTS.md：用它", async () => {
    const d = await home({ "AGENTS.md": "# 我的规矩\n用中文回答。\n" });
    expect(await findCodexUserInstructions(d)).toEqual({ path: join(d, "AGENTS.md"), file: "AGENTS.md" });
  });

  it("AGENTS.md 只有空白：不算", async () => {
    expect(await findCodexUserInstructions(await home({ "AGENTS.md": " \n\t\n" }))).toBeNull();
  });

  it("override 不空：用 override，不管 AGENTS.md", async () => {
    const d = await home({ "AGENTS.override.md": "覆盖", "AGENTS.md": "原来的" });
    expect(await findCodexUserInstructions(d)).toEqual({ path: join(d, "AGENTS.override.md"), file: "AGENTS.override.md" });
  });

  it("只有 override：用 override", async () => {
    const d = await home({ "AGENTS.override.md": "覆盖" });
    expect((await findCodexUserInstructions(d))?.file).toBe("AGENTS.override.md");
  });

  it("override 只有空白：退回 AGENTS.md", async () => {
    const d = await home({ "AGENTS.override.md": "\n  \n", "AGENTS.md": "原来的" });
    expect(await findCodexUserInstructions(d)).toEqual({ path: join(d, "AGENTS.md"), file: "AGENTS.md" });
  });

  it("两个都只有空白：null", async () => {
    expect(await findCodexUserInstructions(await home({ "AGENTS.override.md": " ", "AGENTS.md": "\n" }))).toBeNull();
  });

  it("override 是目录（读不出来）：跳过，看 AGENTS.md", async () => {
    const d = await home({ "AGENTS.override.md": "dir", "AGENTS.md": "原来的" });
    expect((await findCodexUserInstructions(d))?.file).toBe("AGENTS.md");
  });

  it("读文件出错：跳过，不往外抛", async () => {
    const seen: string[] = [];
    const r = await findCodexUserInstructions("/x", async (p) => {
      seen.push(p);
      throw new Error("EACCES");
    });
    expect(r).toBeNull();
    expect(seen).toEqual([join("/x", "AGENTS.override.md"), join("/x", "AGENTS.md")]);
  });
});
