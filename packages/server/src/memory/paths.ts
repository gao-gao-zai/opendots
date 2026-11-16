// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆仓库的路径（m3-spec 3.2）：目录名只用 Dot 编号，文件名只用记忆编号。编号先按平台生成的格式核对，再拼路径，
// 永远不用模型或你给的文字拼路径。编号的格式照 contracts 的 ids.ts：`<前缀>_<uuidv7>`（小写十六进制）。
// 确定性的写法（`dot:…`）不收：它允许任意非空白字符，拼进路径就是一个穿越的口子。
import { join } from "node:path";
import { PROFILE_SCOPE } from "@opendots/contracts";
import { EffectFatalError } from "../types.ts";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Dot 编号（m3-spec 3.2 写的是 `^dot_[0-9a-f-]{36}$`，这里按 uuid 的分段写得更严）。 */
export const DOT_ID_RE = new RegExp(`^dot_${UUID}$`);
export const MEMORY_ID_RE = new RegExp(`^mem_${UUID}$`);

/** 编号不对，不拼路径。动作执行器把它当确定性失败（重试也没用）。 */
export class MemoryPathError extends EffectFatalError {
  constructor(what: string, value: string) {
    super("other", `${what}的格式不对，不拼路径：${JSON.stringify(value.slice(0, 80))}`);
    this.name = "MemoryPathError";
  }
}

export function isMemoryScope(scope: string): boolean {
  return scope === PROFILE_SCOPE || DOT_ID_RE.test(scope);
}

/** 一个仓库的目录：memory/dots/<Dot 编号>，或者 memory/profile。 */
export function repoDir(memoryDir: string, scope: string): string {
  if (scope === PROFILE_SCOPE) return join(memoryDir, "profile");
  if (!DOT_ID_RE.test(scope)) throw new MemoryPathError("记忆仓库编号", scope);
  return join(memoryDir, "dots", scope);
}

/** 仓库里一条记忆的文件：POSIX 写法（isomorphic-git 的 filepath 一律用 `/` 拼，m3-spec 3.3）。 */
export function entryFile(memoryId: string): string {
  if (!MEMORY_ID_RE.test(memoryId)) throw new MemoryPathError("记忆编号", memoryId);
  return `entries/${memoryId}.md`;
}

export const INDEX_FILE = "index.md";
export const PROFILE_FILE = "profile.md";
