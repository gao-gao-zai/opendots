// SPDX-License-Identifier: GPL-3.0-or-later
// D1（m7-spec 7.2）：ws.read、ws.docDiff 一次回复 ≤ 1 MiB，超了截断、标截断了；doc_diff 的下一页从截断处接着读（按码点）。
import { describe, expect, it } from "vitest";
import { capReplyText, OP_SCHEMAS, toWsResult, WS_READ_MAX_TEXT_JSON_BYTES } from "../src/index.ts";

describe("回复的大小上限", () => {
  it("没超不动；超了按 JSON 转义后的字节数截，不切开字符", () => {
    expect(capReplyText("abc", 10)).toEqual({ text: "abc", kept: null });
    // "😀" 是一个码点，JSON 里 4 个 UTF-8 字节
    const c = capReplyText("😀😀😀", 9);
    expect(c).toEqual({ text: "😀😀", kept: 2 });
    // 控制字符转义成 \u0001（6 字节）
    expect(capReplyText("\u0001\u0001", 7)).toEqual({ text: "\u0001", kept: 1 });
  });

  it("toWsResult：doc_diff 截断后的下一页偏移 = 这一页起点 + 留下的码点数；整条结果过 schema", () => {
    const big = "字".repeat(WS_READ_MAX_TEXT_JSON_BYTES); // 每个 3 字节，肯定超
    const r = toWsResult({ kind: "ok", text: big, truncated: false, nextOffset: null, docPath: "a.md" }, 100);
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.truncated).toBe(true);
    expect(r.nextOffset).toBe(100 + [...r.text].length);
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(1024 * 1024);
    expect(OP_SCHEMAS["ws.docDiff"]!.result.safeParse(r).success).toBe(true);
    // 别的操作只标截断了，没有下一页
    const t = toWsResult({ kind: "ok", text: big, truncated: false, nextOffset: null }, null);
    expect(t).toMatchObject({ kind: "ok", truncated: true, nextOffset: null, docPath: null });
    expect(toWsResult({ kind: "error", code: "not_doc", message: "x".repeat(5000) }, null)).toMatchObject({ kind: "error", code: "not_doc" });
  });

  it("参数 schema：路径要是规范化的绝对路径，offset 是非负整数", () => {
    const s = OP_SCHEMAS["ws.docDiff"]!.params;
    const ok = { git: "/usr/bin/git", workspacePath: "/srv/p", docRules: ["*.md"], startCommit: "abc", path: "a.md", offset: 0 };
    expect(s.safeParse(ok).success).toBe(true);
    expect(s.safeParse({ ...ok, offset: -1 }).success).toBe(false);
    expect(s.safeParse({ ...ok, workspacePath: "/srv/p/../x" }).success).toBe(false);
    expect(s.safeParse({ ...ok, workspacePath: "srv/p" }).success).toBe(false);
    const r = OP_SCHEMAS["ws.read"]!.params;
    expect(r.safeParse({ git: "/usr/bin/git", workspacePath: "/srv/p", docRules: [], params: { op: "tree" } }).success).toBe(true);
    expect(r.safeParse({ git: "/usr/bin/git", workspacePath: "/srv/p", docRules: [], params: { op: "cat" } }).success).toBe(false);
  });
});
