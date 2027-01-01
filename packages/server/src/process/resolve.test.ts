// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { CommandNotFoundError, envGet, resolveCommand, type ResolveFs } from "./resolve.ts";

const fsOf = (files: string[]): ResolveFs => ({ isExecutable: (p) => files.includes(p) });

describe("resolveCommand（POSIX）", () => {
  const fs = fsOf(["/usr/bin/git", "/opt/x/bin/codex", "/work/tool"]);
  it("按 env 里的 PATH 找", () => {
    expect(resolveCommand("git", { env: { PATH: "/bin:/usr/bin" }, cwd: "/work", platform: "linux", fs })).toBe("/usr/bin/git");
    expect(resolveCommand("codex", { env: { PATH: "/opt/x/bin" }, cwd: "/", platform: "linux", fs })).toBe("/opt/x/bin/codex");
  });
  it("带斜杠的按 cwd 解析；不在当前目录里找", () => {
    expect(resolveCommand("./tool", { env: {}, cwd: "/work", platform: "linux", fs })).toBe("/work/tool");
    expect(() => resolveCommand("tool", { env: { PATH: ":." }, cwd: "/work", platform: "linux", fs })).toThrow(CommandNotFoundError);
  });
  it("env 里没有 PATH 时退回平台的 PATH", () => {
    expect(resolveCommand("git", { env: {}, cwd: "/", platform: "linux", fs, fallbackPath: "/usr/bin" })).toBe("/usr/bin/git");
  });
});

describe("resolveCommand（Windows）", () => {
  const fs = fsOf(["C:\\Tools\\codex.exe", "C:\\Tools\\npm.cmd", "C:\\Git\\cmd\\git.exe", "D:\\w\\run.exe"]);
  const env = { Path: "C:\\Git\\cmd;C:\\Tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  it("变量名不区分大小写，按 PATHEXT 补扩展名", () => {
    expect(envGet(env, "PATH", true)).toBe(env.Path);
    expect(resolveCommand("git", { env, cwd: "D:\\w", platform: "win32", fs })).toBe("C:\\Git\\cmd\\git.exe");
    expect(resolveCommand("codex.exe", { env, cwd: "D:\\w", platform: "win32", fs })).toBe("C:\\Tools\\codex.exe");
    expect(resolveCommand(".\\run", { env, cwd: "D:\\w", platform: "win32", fs })).toBe("D:\\w\\run.exe");
  });
  it("不支持批处理文件", () => {
    expect(() => resolveCommand("npm", { env, cwd: "D:\\w", platform: "win32", fs })).toThrow(/批处理/);
  });
  it("PATHEXT 缺少 .EXE 时，已发现的绝对路径仍能启动", () => {
    expect(resolveCommand("C:\\Tools\\codex.exe", { env: { PATHEXT: ".CMD" }, cwd: "D:\\w", platform: "win32", fs })).toBe("C:\\Tools\\codex.exe");
  });
});
