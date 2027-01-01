// SPDX-License-Identifier: GPL-3.0-or-later
// 构建写入的独立配置技能：精确清单、普通文件及转换后正文的核验。
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { configSkillDir } from "../../../packages/server/src/agent-guide/source.ts";

function safeParts(path: string): string[] {
  const parts = path.split("/");
  const hasControl = Array.from(path).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
  if (hasControl || /[<>:"\\|?*]/.test(path) || parts.some(part => part === "" || part === "." || part === ".." || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))
    throw new Error(`配置技能清单有不安全的相对路径：${JSON.stringify(path)}`);
  return parts;
}

const baseParts = ["app", ...safeParts(configSkillDir)];
export const PACKAGED_SKILLS_DIRECTORY = `${baseParts.slice(0, 2).join("/")}/`;

/** files 是 configSkillFiles 的键；包括所有父目录，空目录和额外嵌套条目也不能漏查。 */
export function configSkillEntries(files: readonly string[]): string[] {
  if (!files.includes("SKILL.md")) throw new Error("配置技能清单缺 SKILL.md");
  const dirs = new Set<string>();
  const paths: string[] = [];
  for (const file of files) {
    const parts = [...baseParts, ...safeParts(file)];
    for (let i = 2; i < parts.length; i++) dirs.add(`${parts.slice(0, i).join("/")}/`);
    paths.push(parts.join("/"));
  }
  if (new Set(paths).size !== paths.length || paths.some(path => dirs.has(`${path}/`))) throw new Error("配置技能清单有重复路径或文件/目录冲突");
  return [...dirs, ...paths].sort();
}

/** 调用者另用 configSkillEntries 对整棵 skills 子树作精确集合比对；这里不跟随链接读取正文。 */
export async function checkConfigSkillContents(root: string, files: ReadonlyMap<string, string>): Promise<string[]> {
  const entries = configSkillEntries([...files.keys()]);
  const out: string[] = [];
  const blocked: string[] = [];
  const belowBlocked = (path: string): boolean => blocked.some(dir => path.startsWith(dir));
  const dirs = ["app/", ...entries.filter(entry => entry.endsWith("/"))].sort((a, b) => a.split("/").length - b.split("/").length);
  for (const dir of dirs) {
    if (belowBlocked(dir)) continue;
    try {
      // A trailing slash makes POSIX resolve the final directory link before lstat.
      const info = await lstat(join(root, dir.slice(0, -1)));
      if (info.isDirectory() && !info.isSymbolicLink()) continue;
      out.push(`${dir} 必须是普通目录，不能是链接或文件`);
    } catch (error) {
      out.push(`无法核对 ${dir}：${(error as Error).message}`);
    }
    blocked.push(dir);
  }
  for (const [file, expected] of files) {
    const path = `${baseParts.join("/")}/${file}`;
    if (belowBlocked(path)) continue;
    try {
      const actual = join(root, path);
      const info = await lstat(actual);
      if (!info.isFile() || info.isSymbolicLink()) out.push(`${path} 必须是普通文件，不能是链接或目录`);
      else if (!(await readFile(actual)).equals(Buffer.from(expected, "utf8"))) out.push(`${path} 与 configSkillFiles 生成的正文不同`);
    } catch (error) {
      out.push(`无法核对 ${path}：${(error as Error).message}`);
    }
  }
  return out;
}
