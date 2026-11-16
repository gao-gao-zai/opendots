// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话里记忆工具、档案工具的调用卡片标题（m3-spec 9.2）：操作和记忆标题，能找到编号时链到记忆页。

const MEMORY_TOOL_OP: Record<string, string> = {
  memory_create: "新建记忆",
  memory_update: "修改记忆",
  memory_delete: "删除记忆",
  memory_view: "查看记忆",
  memory_search: "搜索记忆",
  user_profile_update: "改用户档案",
  dot_memory_index: "看记忆索引",
};

export interface MemoryToolSummary {
  op: string;
  /** 记忆标题或搜索词；取不到时为 null。 */
  title: string | null;
  /** 链到记忆页的那一条；档案工具为 "profile"。 */
  memoryId: string | null;
}

/**
 * 记忆工具的调用卡片标题：操作和记忆标题，能找到编号时链到记忆页。memory_create 的编号在结果里
 * （"已存为 mem_…"），其余在参数里。不是记忆工具时为 null。
 */
export function memoryToolSummary(name: string, args: unknown, resultText: string | null): MemoryToolSummary | null {
  const op = MEMORY_TOOL_OP[name];
  if (!op) return null;
  const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  if (name === "user_profile_update") return { op, title: null, memoryId: "profile" };
  if (name === "memory_search") return { op, title: s(a.query), memoryId: null };
  if (name === "dot_memory_index") return { op, title: null, memoryId: null };
  const fromResult = resultText ? (/\bmem_[A-Za-z0-9_-]+/.exec(resultText)?.[0] ?? null) : null;
  return { op, title: s(a.title), memoryId: s(a.memoryId) ?? fromResult };
}
