// SPDX-License-Identifier: GPL-3.0-or-later
// 把外部来的 JSON 写成缩进的文字：fetch_url 抓到的 application/json 网页、MCP 工具结果里的 structuredContent。
// 这两处都在主线程上（m2-spec 4.1"同步的重活放进 worker_threads"），所以输出有字数上限，写到上限就停，耗时只和上限成正比。
// 不直接用 JSON.stringify(v, null, 2)：缩进随嵌套深度平方增长，10 KB 的 "[[[…]]]" 能写成 5000 万字，
// 不到 1 MB 的输入能在主线程卡二三十秒再抛 "Invalid string length"；它还是递归的，嵌套几千层就栈溢出。这里用显式的栈，不递归。

export interface JsonTextResult {
  text: string;
  /** 超过上限，text 只是前 maxChars 个字。 */
  truncated: boolean;
}

/** JSON.stringify 不写的值（对象里跳过这一项，数组里写 null）。 */
function skipped(v: unknown): boolean {
  return v === undefined || typeof v === "function" || typeof v === "symbol";
}

type Frame = { arr: readonly unknown[]; i: number } | { obj: Record<string, unknown>; keys: string[]; i: number; wrote: boolean };

/** 缓存的缩进（换行加空格）最多到这么深，再深的现造。 */
const PAD_CACHE_DEPTH = 256;

/**
 * 和 `JSON.stringify(value, null, indent)` 一样的写法（只管 JSON.parse 得出的那几种值：对象、数组、字符串、数字、布尔、null），
 * 写到 maxChars 个字为止，超过的截掉、truncated 为 true。不抛错（嵌套再深也不会栈溢出），耗时和 maxChars 同量级
 * （另外每个写到的对象要列一遍键）。
 */
export function jsonText(value: unknown, maxChars: number, indent = 2): JsonTextResult {
  const max = Math.max(0, Math.floor(maxChars));
  const out: string[] = [];
  let len = 0;
  let full = false;
  const emit = (s: string): void => {
    if (len + s.length <= max) {
      out.push(s);
      len += s.length;
    } else {
      out.push(s.slice(0, max - len));
      len = max;
      full = true;
    }
  };
  const pads: string[] = [];
  // 换行加缩进；很深的时候只造放得下的那么长（多一个字，让 emit 知道放不下）
  const pad = (depth: number): string => {
    if (indent <= 0) return "";
    if (depth < PAD_CACHE_DEPTH) return (pads[depth] ??= `\n${" ".repeat(indent * depth)}`);
    return `\n${" ".repeat(Math.min(indent * depth, max - len + 1))}`;
  };
  // 很长的字符串只转义放得下的那一段（转义只会变长，截掉的部分反正写不下）
  const str = (s: string): string => JSON.stringify(s.length > max - len ? s.slice(0, max - len + 1) : s);
  const colon = indent > 0 ? ": " : ":";
  const stack: Frame[] = [];
  const write = (v: unknown): void => {
    if (typeof v === "string") emit(str(v));
    else if (typeof v === "number") emit(Number.isFinite(v) ? String(v) : "null");
    else if (typeof v === "boolean") emit(v ? "true" : "false");
    else if (v === null || skipped(v)) emit("null");
    else if (typeof v === "bigint") emit(String(v));
    else if (Array.isArray(v)) {
      if (v.length === 0) emit("[]");
      else {
        emit("[");
        stack.push({ arr: v, i: 0 });
      }
    } else {
      emit("{");
      stack.push({ obj: v as Record<string, unknown>, keys: Object.keys(v as object), i: 0, wrote: false });
    }
  };
  write(value);
  while (stack.length > 0 && !full) {
    const f = stack[stack.length - 1]!;
    const depth = stack.length;
    if ("arr" in f) {
      if (f.i >= f.arr.length) {
        stack.pop();
        emit(pad(depth - 1));
        emit("]");
        continue;
      }
      if (f.i > 0) emit(",");
      emit(pad(depth));
      write(f.arr[f.i++]);
      continue;
    }
    while (f.i < f.keys.length && skipped(f.obj[f.keys[f.i]!])) f.i++;
    if (f.i >= f.keys.length) {
      stack.pop();
      if (f.wrote) emit(pad(depth - 1));
      emit("}");
      continue;
    }
    const k = f.keys[f.i++]!;
    if (f.wrote) emit(",");
    f.wrote = true;
    emit(pad(depth));
    emit(str(k));
    emit(colon);
    write(f.obj[k]);
  }
  return { text: out.join(""), truncated: full };
}

/**
 * 一段 JSON 文字最深嵌套几层（字符串里的括号不算）；超过 stopAbove 就不再往下数，直接返回 stopAbove + 1。
 * 只是数括号，不检查写法对不对，耗时和长度成正比。用来在 JSON.parse 之前挡住很深的嵌套：
 * JSON.parse 一个 200 万字、嵌套 100 万层的数组要将近一秒，全在主线程上。
 */
export function jsonNestingDepth(text: string, stopAbove = Number.POSITIVE_INFINITY): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++; // 反斜杠：跳过下一个字
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) {
      depth++;
      if (depth > deepest) {
        deepest = depth;
        if (deepest > stopAbove) return deepest;
      }
    } else if (c === 0x5d || c === 0x7d) depth = Math.max(0, depth - 1);
  }
  return deepest;
}
