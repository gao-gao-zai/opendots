// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 回放转录（m1-spec 9.4）：NDJSON，一行一个条目。
// - expect_outbound：断言我们发出的下一帧。字符串 "$id:<名字>" 是编号占位符，第一次出现时记下实际的值，
//   之后出现必须相同；"$any" 匹配任何值。`partial: true` 时对象只核对写出来的键。
// - emit_inbound：回放 Codex 发来的帧，其中的 "$id:<名字>" 换成记下的值。
// - runtime_exit：进程退出。
// - note：说明，回放时跳过。
export type TranscriptEntry =
  | { type: "expect_outbound"; frame: unknown; partial?: boolean; note?: string }
  | { type: "emit_inbound"; frame: unknown; note?: string }
  | { type: "runtime_exit"; code?: number | null; signal?: string | null; note?: string }
  | { type: "note"; text: string };

export class TranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 解析 NDJSON 转录；空行跳过。 */
export function parseTranscript(text: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? "").trim();
    if (line === "") continue;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      throw new TranscriptError(`第 ${i + 1} 行不是 JSON`);
    }
    if (!isRecord(v) || typeof v.type !== "string") throw new TranscriptError(`第 ${i + 1} 行缺少 type`);
    switch (v.type) {
      case "expect_outbound":
      case "emit_inbound":
        if (!("frame" in v)) throw new TranscriptError(`第 ${i + 1} 行缺少 frame`);
        out.push(v as TranscriptEntry);
        break;
      case "runtime_exit":
      case "note":
        out.push(v as TranscriptEntry);
        break;
      default:
        throw new TranscriptError(`第 ${i + 1} 行：不认识的条目 ${v.type}`);
    }
  }
  return out;
}

export function serializeTranscript(entries: TranscriptEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

const ID_PLACEHOLDER = /^\$id:(.+)$/;

/** 按占位符规则比较；返回不一致的地方（空数组表示一致）。 */
export function matchFrame(
  expected: unknown,
  actual: unknown,
  bindings: Map<string, unknown>,
  partial = false,
  path = "$",
): string[] {
  if (typeof expected === "string") {
    if (expected === "$any") return [];
    const m = ID_PLACEHOLDER.exec(expected);
    if (m) {
      const name = m[1] as string;
      if (!bindings.has(name)) {
        bindings.set(name, actual);
        return [];
      }
      return JSON.stringify(bindings.get(name)) === JSON.stringify(actual)
        ? []
        : [`${path}：占位符 ${expected} 应为 ${JSON.stringify(bindings.get(name))}，实际 ${JSON.stringify(actual)}`];
    }
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${path}：应为数组，实际 ${JSON.stringify(actual)}`];
    if (expected.length !== actual.length) return [`${path}：数组长度应为 ${expected.length}，实际 ${actual.length}`];
    return expected.flatMap((e, i) => matchFrame(e, actual[i], bindings, partial, `${path}[${i}]`));
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return [`${path}：应为对象，实际 ${JSON.stringify(actual)}`];
    const problems: string[] = [];
    for (const k of Object.keys(expected)) {
      if (!(k in actual)) {
        problems.push(`${path}.${k}：缺少`);
        continue;
      }
      problems.push(...matchFrame(expected[k], actual[k], bindings, partial, `${path}.${k}`));
    }
    if (!partial) for (const k of Object.keys(actual)) if (!(k in expected)) problems.push(`${path}.${k}：多出来的字段 ${JSON.stringify(actual[k])}`);
    return problems;
  }
  return JSON.stringify(expected) === JSON.stringify(actual) ? [] : [`${path}：应为 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`];
}

/** 把帧里的 "$id:<名字>" 换成记下的值。 */
export function substitute(frame: unknown, bindings: Map<string, unknown>): unknown {
  if (typeof frame === "string") {
    const m = ID_PLACEHOLDER.exec(frame);
    if (!m) return frame;
    const name = m[1] as string;
    if (!bindings.has(name)) throw new TranscriptError(`占位符 ${frame} 还没有出现在发出的帧里`);
    return bindings.get(name);
  }
  if (Array.isArray(frame)) return frame.map((f) => substitute(f, bindings));
  if (isRecord(frame)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(frame)) out[k] = substitute(v, bindings);
    return out;
  }
  return frame;
}

/**
 * spike 日志（`{t, dir, msg}`，dir 为 in / out / mark / stderr）转成转录。
 * 我们发出的请求编号换成占位符 `$id:<原编号>`，Codex 的响应里同样换；其余原样保留。
 */
export function transcriptFromSpikeLog(text: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  const outboundIds = new Set<unknown>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const rec = JSON.parse(line) as { dir?: string; msg?: unknown };
    const msg = rec.msg;
    if (rec.dir === "out" && isRecord(msg)) {
      const frame = { ...msg };
      if ("method" in frame && "id" in frame) {
        outboundIds.add(frame.id);
        frame.id = `$id:${String(frame.id)}`;
      }
      out.push({ type: "expect_outbound", frame });
    } else if (rec.dir === "in" && isRecord(msg)) {
      const frame = { ...msg };
      if (!("method" in frame) && "id" in frame && outboundIds.has(frame.id)) frame.id = `$id:${String(frame.id)}`;
      out.push({ type: "emit_inbound", frame });
    } else if (rec.dir === "mark") {
      out.push({ type: "note", text: JSON.stringify(msg) });
    }
  }
  return out;
}
