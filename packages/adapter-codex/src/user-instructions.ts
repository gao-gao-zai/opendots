// SPDX-License-Identifier: GPL-3.0-or-later
// 你在 CODEX_HOME 里放的用户级说明（m5-spec 2.16、3.2，D-314）。Dot 的 app-server 用你的 CODEX_HOME（3.1），
// `project_doc_max_bytes = 0` 只去掉项目里的 AGENTS.md；`<CODEX_HOME>/AGENTS.md` 照样作为一条 user 消息
// （"# AGENTS.md instructions"）进每个 Dot 线程，0.169.0 没有关掉它的设置。
//
// 先后顺序照 Codex 0.169.0（离线核对）：先看 AGENTS.override.md，读得出来、去掉首尾空白后不空就用它；
// 否则看 AGENTS.md，规则一样。读不出来的（不存在、是目录、没权限）跳过。Codex 每一轮都重新读。
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const CODEX_USER_INSTRUCTION_FILES = ["AGENTS.override.md", "AGENTS.md"] as const;
export type CodexUserInstructionFile = (typeof CODEX_USER_INSTRUCTION_FILES)[number];

export interface CodexUserInstructions {
  /** 生效的那个文件的完整路径。 */
  path: string;
  file: CodexUserInstructionFile;
}

/** 照 Codex 的先后顺序找出生效的用户级说明文件；没有生效的返回 null。只读，不改任何文件。 */
export async function findCodexUserInstructions(
  codexHome: string,
  read: (path: string) => Promise<string> = (p) => readFile(p, "utf8"),
): Promise<CodexUserInstructions | null> {
  for (const file of CODEX_USER_INSTRUCTION_FILES) {
    const path = join(codexHome, file);
    let text: string;
    try {
      text = await read(path);
    } catch {
      continue;
    }
    if (text.trim() !== "") return { path, file };
  }
  return null;
}
