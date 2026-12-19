// SPDX-License-Identifier: GPL-3.0-or-later
// 一次"看请求里的工具"：用给定的线程参数开线程、跑一轮（假模型回一句话），从假 Responses 服务记下的第一个请求里取工具清单，
// 记下这期间 Codex 推的配置警告，然后 thread/unsubscribe。
import type { AppServer } from "./app-server.ts";
import { codeModeNested, flatToolNames, type FakeResponses, type RecordedRequest } from "./fake-responses.ts";

export interface ToolSnapshot {
  ok: boolean;
  error?: { code: number | null; message: string };
  /** 直接给模型的工具（"<命名空间>/<类型>:<名字>" 或 "<类型>:<名字>"）。 */
  tools: string[];
  /** code mode 的 exec 里能调的嵌套工具。 */
  nested: string[];
  /** configWarning、warning、deprecationNotice 的文字。 */
  warnings: string[];
  threadId?: string;
  request?: RecordedRequest;
  turnStatus?: string;
}

const WARN_METHODS = new Set(["configWarning", "warning", "deprecationNotice"]);

export async function toolSnapshot(s: AppServer, fake: FakeResponses, params: Record<string, unknown>, opts: { keepThread?: boolean; prompt?: string } = {}): Promise<ToolSnapshot> {
  const noteFrom = s.notes.length;
  const reqFrom = fake.requests.length;
  const st = await s.tryRequest("thread/start", params);
  const warnings = () =>
    s.notes
      .slice(noteFrom)
      .filter((n) => WARN_METHODS.has(n.method))
      .map((n) => String(n.params.summary ?? n.params.message ?? JSON.stringify(n.params)));
  if (!st.ok) return { ok: false, error: { code: st.error.code, message: st.error.message }, tools: [], nested: [], warnings: warnings() };
  const threadId = String((st.result.thread as { id: string }).id);
  const turn = await s.runTurn(threadId, opts.prompt ?? "hello");
  const req = fake.requests.slice(reqFrom).find((r) => r.method === "POST" && r.path.endsWith("/responses"));
  if (!opts.keepThread) await s.tryRequest("thread/unsubscribe", { threadId });
  return {
    ok: true,
    tools: req ? flatToolNames(req.body) : [],
    nested: req ? codeModeNested(req.body) : [],
    warnings: [...new Set(warnings())],
    threadId,
    ...(req ? { request: req } : {}),
    turnStatus: turn.status,
  };
}

/** 两次快照的差别。 */
export function toolDiff(base: ToolSnapshot, other: ToolSnapshot): { added: string[]; removed: string[] } {
  const a = new Set([...base.tools, ...base.nested.map((n) => `exec>${n}`)]);
  const b = new Set([...other.tools, ...other.nested.map((n) => `exec>${n}`)]);
  return { added: [...b].filter((x) => !a.has(x)).sort(), removed: [...a].filter((x) => !b.has(x)).sort() };
}

/** 不是 OpenDots 的 MCP 工具的那些（直接的和 exec 里嵌套的都算）。 */
export function nonDotTools(snap: ToolSnapshot, mcpNamespace = "mcp__opendots_dot"): string[] {
  return [...snap.tools.filter((t) => !t.startsWith(`${mcpNamespace}/`)), ...snap.nested.map((n) => `exec>${n}`)].sort();
}
