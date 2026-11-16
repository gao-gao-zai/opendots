// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 A 块（记忆的决策）单元测试共用的布置：两个专业 Dot 和一个总 Dot（m2-a-helpers 的 setupA），
// 以 Dot 身份提交时补上 cmd:dot:<会话>:… 的命令编号（决策函数靠它认调用方）。
import type { CommandBodyInput, MemoryWrite } from "@opendots/contracts";
import { CoreSim, setupA } from "./m2-a-helpers.ts";

export { setupA };

let seq = 0;

/** 以某个 Dot 的身份提交（工具调用的命令编号）。 */
export function asDot(s: CoreSim, dotId: string, body: CommandBodyInput) {
  const sid = s.get("dots", dotId).currentSessionId!;
  return s.try("dot", body, `cmd:dot:${sid}:${9000 + ++seq}:0`);
}

export function ok<T = Record<string, unknown>>(r: ReturnType<CoreSim["try"]>): T {
  if (!r.ok) throw new Error(`被拒绝：${r.code} ${r.message}`);
  return r.result as T;
}

export interface MemResult {
  memoryId: string;
  rev: number;
  writeId: string;
  status: string;
}

export const content = (title: string, extra: Record<string, unknown> = {}) => ({
  type: "preference" as const,
  title,
  description: `${title}的说明`,
  body: `${title}的正文`,
  ...extra,
});

/** Dot 给自己建一条记忆。 */
export function dotCreate(s: CoreSim, dotId: string, title: string, extra: Record<string, unknown> = {}): MemResult {
  return ok<MemResult>(asDot(s, dotId, { type: "memory.create", payload: { dotId, ...content(title), reason: "记一下", by: "dot", ...extra } as never }));
}

/** 你在网页上给某个 Dot 建一条。 */
export function userCreate(s: CoreSim, dotId: string, title: string, extra: Record<string, unknown> = {}): MemResult {
  return ok<MemResult>(s.try("user", { type: "memory.create", payload: { dotId, ...content(title), by: "user", ...extra } as never }));
}

export function writesOf(s: CoreSim, scope: string): MemoryWrite[] {
  return s.state.find("memoryWrites", { scope }, { orderBy: "rev" });
}

/** 某个仓库还没开始的 memory.commit。 */
export function pendingCommits(s: CoreSim, scope: string) {
  return s.pending("memory.commit", (e) => (e.body.payload as { scope: string }).scope === scope);
}

/** 读模型里一共有几条写入（被拒绝的命令不该多出写入）。 */
export function writeCount(s: CoreSim): number {
  return s.state.count("memoryWrites", {});
}
