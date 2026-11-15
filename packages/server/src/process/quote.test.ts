// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { posixJoin, posixQuote, posixSplit, windowsJoin, windowsQuoteArg, windowsSplit } from "./quote.ts";

const tricky = [
  "",
  "plain",
  "with space",
  "tab\there",
  "new\nline",
  "it's",
  `"quoted"`,
  `a\\b`,
  `a\\\\b`,
  `trailing\\`,
  `trailing space\\`,
  `\\"`,
  `a\\"b`,
  `a\\\\"b c`,
  "$HOME `x` ${y}",
  "中文 参数",
  "--flag=value with space",
];

describe("POSIX 命令行", () => {
  it("安全的参数原样输出，其余用单引号", () => {
    expect(posixQuote("/usr/bin/codex")).toBe("/usr/bin/codex");
    expect(posixQuote("app-server")).toBe("app-server");
    expect(posixQuote("a b")).toBe("'a b'");
    expect(posixQuote("it's")).toBe(`'it'\\''s'`);
    expect(posixQuote("")).toBe("''");
  });

  it("拼接后能原样拆回来", () => {
    expect(posixSplit(posixJoin(tricky))).toEqual(tricky);
  });

  it("也认双引号和反斜杠", () => {
    expect(posixSplit(`a "b c" d\\ e "x\\"y"`)).toEqual(["a", "b c", "d e", 'x"y']);
    expect(() => posixSplit("'open")).toThrow();
  });
});

describe("Windows 命令行", () => {
  it("按 MSVCRT 的规则加引号", () => {
    expect(windowsQuoteArg("plain")).toBe("plain");
    expect(windowsQuoteArg(`a\\\\\\b`)).toBe(`a\\\\\\b`);
    expect(windowsQuoteArg(`a"b`)).toBe(`"a\\"b"`);
    expect(windowsQuoteArg(`a\\"b`)).toBe(`"a\\\\\\"b"`);
    expect(windowsQuoteArg(`a b\\`)).toBe(`"a b\\\\"`);
    expect(windowsQuoteArg("")).toBe(`""`);
  });

  it("程序名有空格时加引号，参数按规则转义；按 CommandLineToArgvW 拆回来一样", () => {
    const argv = ["C:\\Program Files\\Codex\\codex.exe", ...tricky];
    const line = windowsJoin(argv);
    expect(line.startsWith(`"C:\\Program Files\\Codex\\codex.exe" `)).toBe(true);
    expect(windowsSplit(line)).toEqual(argv);
  });

  it("程序名末尾的反斜杠不影响后面的参数", () => {
    const argv = ["C:\\dir with space\\", "x y"];
    expect(windowsSplit(windowsJoin(argv))).toEqual(argv);
  });

  it("程序路径里不能有引号", () => {
    expect(() => windowsJoin([`C:\\a"b.exe`])).toThrow();
  });
});
