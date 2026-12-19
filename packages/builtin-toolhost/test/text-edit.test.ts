// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { MAX_WRITE_BYTES } from "../src/protocol.ts";
import { applyTextEdits, makeTextDiff, MAX_DIFF_BYTES } from "../src/text-edit.ts";

describe("pure batch text editing", () => {
  it("keeps legacy parameters and returns a bounded diff", () => {
    expect(applyTextEdits("one\ntwo\n", { oldText: "two", newText: "three" })).toMatchObject({ content: "one\nthree\n", firstChangedLine: 2, diffTruncated: false });
    expect(applyTextEdits("one\ntwo\n", { oldText: "two", newText: "three" }).diff).toContain("-two\n+three\n");
  });

  it("locates all edits in the original rather than cascading them", () => {
    expect(applyTextEdits("first second", { edits: [{ oldText: "second", newText: "third" }, { oldText: "first", newText: "second" }] }).content).toBe("second third");
    expect(() => applyTextEdits("first", { edits: [{ oldText: "first", newText: "second" }, { oldText: "second", newText: "third" }] })).toThrow(expect.objectContaining({ code: "edit_not_found" }));
  });

  it("rejects overlapping occurrences and overlapping batch ranges", () => {
    expect(() => applyTextEdits("aaa", { oldText: "aa", newText: "x" })).toThrow(expect.objectContaining({ code: "edit_not_unique" }));
    expect(() => applyTextEdits("abcdef", { edits: [{ oldText: "abc", newText: "x" }, { oldText: "cde", newText: "y" }] })).toThrow(expect.objectContaining({ code: "edit_overlap" }));
    expect(applyTextEdits("abcd", { edits: [{ oldText: "ab", newText: "x" }, { oldText: "cd", newText: "y" }] }).content).toBe("xy");
  });

  it("preserves BOM, CRLF, and mixed endings outside and inside the edit", () => {
    const source = "\uFEFFone\r\ntwo\nthree\r\nfour\n";
    expect(applyTextEdits(source, { oldText: "one\ntwo\nthree", newText: "ONE\nTWO\nTHREE" }).content).toBe("\uFEFFONE\r\nTWO\nTHREE\r\nfour\n");
    expect(applyTextEdits(source, { oldText: "two\r\nthree", newText: "TWO\r\nTHREE" }).content).toBe("\uFEFFone\r\nTWO\nTHREE\r\nfour\n");
    expect(applyTextEdits(source, { oldText: "one\ntwo", newText: "one\ntwo" }).content).toBe(source);
  });

  it("maps boundaries immediately before and after CRLF correctly", () => {
    expect(applyTextEdits("a\r\nb\r\nc", { edits: [{ oldText: "a\n", newText: "A\n" }, { oldText: "b", newText: "B" }, { oldText: "\nc", newText: "\nC" }] }).content).toBe("A\r\nB\r\nC");
  });

  it("checks uniqueness after normalization and keeps Unicode offsets", () => {
    expect(() => applyTextEdits("a\r\nb a\nb", { oldText: "a\nb", newText: "x" })).toThrow(expect.objectContaining({ code: "edit_not_unique" }));
    expect(applyTextEdits("😀\r\n字\r\nend", { oldText: "字\nend", newText: "词\nEND" }).content).toBe("😀\r\n词\r\nEND");
  });

  it("uses the nearby line ending for newly inserted lines", () => {
    expect(applyTextEdits("a\r\nb", { oldText: "b", newText: "b\nc" }).content).toBe("a\r\nb\r\nc");
    expect(applyTextEdits("a\nb\r\nc", { oldText: "b", newText: "B\nx" }).content).toBe("a\nB\r\nx\r\nc");
    expect(applyTextEdits("plain", { oldText: "plain", newText: "plain\r\ntext" }).content).toBe("plain\ntext");
  });

  it("keeps interior and replacement BOM characters rather than silently removing them", () => {
    expect(applyTextEdits("\uFEFFa\uFEFFb", { oldText: "a", newText: "x\uFEFF" }).content).toBe("\uFEFFx\uFEFF\uFEFFb");
    expect(applyTextEdits("a", { oldText: "a", newText: "\uFEFFx" }).content).toBe("\uFEFFx");
  });

  it.each([
    {}, { oldText: "", newText: "x" }, { oldText: "a", newText: null }, { oldText: "a\0", newText: "x" },
    { edits: [] }, { edits: "wrong" }, { edits: [null] }, { edits: [{ oldText: "a" }] },
    { edits: [{ oldText: "a", newText: "b" }], oldText: "a" },
    { edits: Array.from({ length: 101 }, () => ({ oldText: "a", newText: "b" })) },
  ])("rejects malformed or ambiguous parameters: %j", (args) => {
    expect(() => applyTextEdits("a", args)).toThrow(expect.objectContaining({ code: "invalid_params" }));
  });

  it("checks UTF-8 output bytes before returning a large result", () => {
    const source = "a" + "b".repeat(MAX_WRITE_BYTES - 1);
    expect(() => applyTextEdits(source, { oldText: "a", newText: "字" })).toThrow(expect.objectContaining({ code: "limit_exceeded" }));
    expect(() => applyTextEdits("a", { oldText: "a", newText: "x".repeat(MAX_WRITE_BYTES + 1) })).toThrow(expect.objectContaining({ code: "limit_exceeded" }));
    expect(() => applyTextEdits("x".repeat(MAX_WRITE_BYTES + 1), { oldText: "x", newText: "y" })).toThrow(expect.objectContaining({ code: "limit_exceeded" }));
  });
});

describe("bounded human-readable text diff", () => {
  it("reports no change without a fake changed line", () => {
    expect(makeTextDiff("same\r\n", "same\r\n")).toEqual({ diff: "", diffTruncated: false, firstChangedLine: null });
  });

  it("handles empty files and missing terminal newlines", () => {
    expect(makeTextDiff("", "a").diff).toBe("--- before\n+++ after\n@@ -0,0 +1,1 @@\n+a\n\\ No newline at end of file\n");
    expect(makeTextDiff("a\n", "").diff).toBe("--- before\n+++ after\n@@ -1,1 +0,0 @@\n-a\n");
  });

  it("keeps three context lines and reports the actual first changed line", () => {
    const source = "a\nb\nc\nd\ne\nf\ng\nh\ni\n";
    const result = makeTextDiff(source, source.replace("e\n", "E\n"));
    expect(result.firstChangedLine).toBe(5);
    expect(result.diff).toBe("--- before\n+++ after\n@@ -2,7 +2,7 @@\n b\n c\n d\n-e\n+E\n f\n g\n h\n");
  });

  it("bounds large diff output by UTF-8 bytes without partial characters", () => {
    const result = makeTextDiff("old\n", "字".repeat(MAX_WRITE_BYTES / 4));
    expect(result.diffTruncated).toBe(true);
    expect(Buffer.byteLength(result.diff)).toBeLessThanOrEqual(MAX_DIFF_BYTES);
    expect(result.diff).not.toContain("\uFFFD");
    expect(result.diff).toContain("diff 已截断");
    expect(result.firstChangedLine).toBe(1);
  });

  it("does not build line arrays for files beyond the file-tool budget", () => {
    expect(makeTextDiff("a", "\n".repeat(MAX_WRITE_BYTES + 1))).toMatchObject({ diffTruncated: true, firstChangedLine: null });
    expect(Buffer.byteLength(makeTextDiff("a", "\n".repeat(MAX_WRITE_BYTES + 1)).diff)).toBeLessThanOrEqual(MAX_DIFF_BYTES);
  });
});
