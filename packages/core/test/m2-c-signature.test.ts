// SPDX-License-Identifier: GPL-3.0-or-later
// C 块：错误签名的规范化和命令指纹（m2-spec 5.4）。
import { describe, expect, it } from "vitest";
import { SIGNATURE_MAX_CHARS, checkSignature, commandHash, errorSignature, normalizeErrorMessage, shortHash } from "../src/signature.ts";
import { checkFailureSignature } from "../src/patrol.ts";

describe("C 块：normalizeErrorMessage", () => {
  it("取第一行（跳过开头的空行），转小写，连续空白并成一个", () => {
    expect(normalizeErrorMessage("\n\n  Error:   Something   Broke \n  at x (y.js)")).toBe("error: something broke");
    expect(normalizeErrorMessage("")).toBe("");
  });

  it("数字和十六进制串换成 #", () => {
    expect(normalizeErrorMessage("failed after 1234 ms, exit 2")).toBe("failed after # ms, exit #");
    expect(normalizeErrorMessage("bad object deadbeef0123 at 0x7ffe12ab")).toBe("bad object # at #");
    expect(normalizeErrorMessage("commit 3f9a2c1b4d5e6f708192a3b4c5d6e7f801234567 not found")).toBe("commit # not found");
    // 全是字母的词不当成十六进制
    expect(normalizeErrorMessage("cafe bad face")).toBe("cafe bad face");
  });

  it("绝对路径只留文件名，Unix 和 Windows 的都认", () => {
    expect(normalizeErrorMessage("ENOENT: open '/home/u/proj/src/a.ts'")).toBe("enoent: open 'a.ts'");
    expect(normalizeErrorMessage("cannot read C:\\Users\\u\\proj\\b.txt")).toBe("cannot read b.txt");
    expect(normalizeErrorMessage("in (/tmp/x/y.js)")).toBe("in (y.js)");
    // 相对路径不动
    expect(normalizeErrorMessage("src/a.ts: syntax error")).toBe("src/a.ts: syntax error");
  });

  it("截到 200 字", () => {
    expect(normalizeErrorMessage("x".repeat(500))).toHaveLength(SIGNATURE_MAX_CHARS);
  });

  it("只差行号、路径、编号的错误签名相同", () => {
    const a = errorSignature("error", "TypeError: cannot read 'x' of undefined at /w/ws_1/src/a.ts:12:5");
    const b = errorSignature("error", "TypeError: cannot read 'x' of undefined at /w/ws_2/src/a.ts:40:9\nstack…");
    expect(a).toBe(b);
    expect(a).toBe("error:typeerror: cannot read 'x' of undefined at a.ts:#:#");
    expect(errorSignature("error", "TypeError: cannot read 'y' of undefined")).not.toBe(a);
  });
});

describe("C 块：项目检查失败的签名", () => {
  it("check:<命令名>:<退出码>，没有退出码时写状态；取第一条没通过的", () => {
    expect(checkSignature(" test ", 1, "failed")).toBe("check:test:1");
    expect(checkSignature("lint", null, "timed_out")).toBe("check:lint:timed_out");
    expect(
      checkFailureSignature([
        { name: "lint", status: "passed", exitCode: 0 },
        { name: "build", status: "skipped", exitCode: null },
        { name: "test", status: "failed", exitCode: 2 },
      ]),
    ).toBe("check:test:2");
    expect(checkFailureSignature([])).toBe("check:项目检查:failed");
  });
});

describe("C 块：命令指纹", () => {
  it("命令行去掉首尾空白，加上目录一起算；固定 16 个十六进制字符", () => {
    expect(commandHash("pnpm test", "/w")).toBe(commandHash("  pnpm test\n", "/w"));
    expect(commandHash("pnpm test", "/w")).not.toBe(commandHash("pnpm test", "/x"));
    expect(commandHash("pnpm test", null)).not.toBe(commandHash("pnpm lint", null));
    expect(shortHash("")).toMatch(/^[0-9a-f]{16}$/);
    expect(shortHash("abc")).toBe(shortHash("abc"));
  });
});
