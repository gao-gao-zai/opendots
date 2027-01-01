// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { configSkillFiles, loadSource } from "../../../packages/server/src/agent-guide/source.ts";
import { checkConfigSkillContents, configSkillEntries } from "./config-skill.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const manual = loadSource(repo, "source");
const files = configSkillFiles(manual);
const roots: string[] = [];
async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "od-skill-check-"));
  roots.push(root);
  for (const [file, content] of files) {
    const path = join(root, "app/skills/opendots-config", file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe("独立配置技能清单", () => {
  it("使用实际生成器的五个文件，精确列出每个父目录", () => {
    expect(configSkillEntries([...files.keys()])).toEqual([
      "app/skills/",
      "app/skills/opendots-config/",
      "app/skills/opendots-config/SKILL.md",
      "app/skills/opendots-config/references/",
      "app/skills/opendots-config/references/README.md",
      "app/skills/opendots-config/references/objects.md",
      "app/skills/opendots-config/references/runtime.md",
      "app/skills/opendots-config/references/settings.md",
    ]);
  });

  it.each(["../outside.md", "/outside.md", "C:/outside.md", "references/../outside.md", "references\\outside.md", "references//outside.md", "./outside.md", "references/x.md:stream", "references/space .", "references/x\u0000.md", "references/NUL.md", "references/a?.md"])("拒绝非规范或不安全的生成路径 %j", path => {
    expect(() => configSkillEntries(["SKILL.md", path])).toThrow(/不安全的相对路径/);
  });

  it("清单必须有入口，且文件不能覆盖目录", () => {
    expect(() => configSkillEntries([])).toThrow(/缺 SKILL.md/);
    expect(() => configSkillEntries(["SKILL.md", "references", "references/settings.md"])).toThrow(/文件\/目录冲突/);
  });
});

describe("独立配置技能正文和文件类型", () => {
  it("生成后的全部正文通过；没有原样复制仓库中的相对链接", async () => {
    const root = await fixture();
    expect(await checkConfigSkillContents(root, files)).toEqual([]);
    const skill = join(root, "app/skills/opendots-config/SKILL.md");
    expect(await readFile(skill, "utf8")).toContain("references/settings.md");
    await writeFile(skill, manual.skill);
    expect((await checkConfigSkillContents(root, files)).join("\n")).toMatch(/SKILL\.md 与 configSkillFiles 生成的正文不同/);
  });

  it("逐字节检出被篡改的手册、缺失文件和把文件换成目录", async () => {
    const root = await fixture();
    const dir = join(root, "app/skills/opendots-config/references");
    await writeFile(join(dir, "settings.md"), files.get("references/settings.md") + "\nextra");
    await rm(join(dir, "objects.md"));
    await rm(join(dir, "runtime.md"));
    await mkdir(join(dir, "runtime.md"));
    const problems = (await checkConfigSkillContents(root, files)).join("\n");
    expect(problems).toMatch(/settings\.md 与 configSkillFiles 生成的正文不同/);
    expect(problems).toMatch(/无法核对 .*objects\.md/);
    expect(problems).toMatch(/runtime\.md 必须是普通文件/);
  });

  it("正文相同也拒绝指向树外的目录链接", async () => {
    const root = await fixture();
    const outside = await fixture();
    const dir = join(root, "app/skills/opendots-config/references");
    await rm(dir, { recursive: true });
    await symlink(join(outside, "app/skills/opendots-config/references"), dir, process.platform === "win32" ? "junction" : "dir");
    expect((await checkConfigSkillContents(root, files)).join("\n")).toMatch(/references\/ 必须是普通目录/);
  });

  it.skipIf(process.platform === "win32")("正文相同也拒绝文件符号链接", async () => {
    const root = await fixture();
    const outside = await fixture();
    const file = "app/skills/opendots-config/SKILL.md";
    await rm(join(root, file));
    await symlink(join(outside, file), join(root, file));
    expect((await checkConfigSkillContents(root, files)).join("\n")).toMatch(/SKILL\.md 必须是普通文件/);
  });
});
