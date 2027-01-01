// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";
import { createLocalCodexBinary } from "./codex-binary.ts";

const user = "D:\\用户\\Test User";
const local = user + "\\AppData\\Local";
const standalone = local + "\\Programs\\OpenAI\\Codex\\bin\\codex.exe";
const current = user + "\\.codex\\packages\\standalone\\current\\bin\\codex.exe";
const desktop = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
const env = { Path: "C:\\Tools", LocalAppData: local, UserProfile: user, OPENDOTS_CODEX_DESKTOP_EXE: desktop };
const cli = "C:\\Tools\\codex.exe";
const none = () => null;

describe("本机 Codex 程序", () => {
  it("手填路径即使无效也不偷偷换程序，清空后恢复自动发现", () => {
    let manual: string | null = "D:\\old\\missing.exe";
    const file = vi.fn((path: string) => path);
    const c = createLocalCodexBinary("win32", env, () => manual, file);
    expect(c.refresh()).toBe("configured");
    expect(c.binary()).toBe(manual);
    expect(file).not.toHaveBeenCalled();
    manual = null;
    expect(c.refresh()).toBe("path");
    expect(c.binary()).toBe(cli);
    manual = "C:\\custom\\program.exe";
    expect(c.binary()).toBe(manual);
  });

  it("按 PATH 顺序查原生程序，忽略批处理、相对目录、UNC 和无效变量", () => {
    const Path = ';.;bin;C:tools;\\work;\\\\server\\share;%MISSING%;C:\\npm;  "%localappdata%\\Programs\\OpenAI\\Codex\\bin" ;C:\\Tools';
    const file = vi.fn((p: string) => p === standalone || p === cli || p.endsWith(".cmd") ? p : null);
    const c = createLocalCodexBinary("win32", { ...env, Path, PATHEXT: ".CMD" }, none, file);
    expect(c.refresh()).toBe("path");
    expect(c.binary()).toBe(standalone);
    expect(file.mock.calls).toEqual([["C:\\npm\\codex.exe"], [standalone]]);
  });

  it("主控 PATH 缺失，重新检测跟随独立版目录联接，删除后回退到已注册桌面版", () => {
    const files = new Map([[desktop, desktop]]);
    const file = vi.fn((p: string) => files.get(p) ?? null);
    const c = createLocalCodexBinary("win32", { ...env, Path: undefined }, none, file);
    expect(c.refresh()).toBe("desktop");
    expect(c.binary()).toBe(desktop);
    files.set(standalone, "D:\\v1\\codex.exe");
    expect(c.refresh()).toBe("standalone");
    files.set(standalone, "D:\\v2\\codex.exe");
    file.mockClear();
    expect(c.binary()).toBe("D:\\v1\\codex.exe");
    expect(file).not.toHaveBeenCalled();
    c.refresh();
    expect(c.binary()).toBe("D:\\v2\\codex.exe");
    files.delete(standalone);
    files.set(current, current);
    expect(c.refresh()).toBe("standalone");
    expect(c.binary()).toBe(current);
    files.delete(current);
    expect(c.refresh()).toBe("desktop");
    expect(c.binary()).toBe(desktop);
    files.clear();
    expect(c.refresh()).toBe("unresolved");
    expect(c.binary()).toBe("codex");
    files.set(standalone, standalone);
    expect(c.refresh()).toBe("standalone");
  });

  it("桌面版提示限官方包，不枚举下载缓存或拼任意程序", () => {
    const file = vi.fn((p: string) => p);
    for (const hint of ["D:\\bad\\codex.exe", desktop.replace("2p2nqsd0c76g0", "other"), desktop + ".cmd"]) {
      const c = createLocalCodexBinary("win32", { OPENDOTS_CODEX_DESKTOP_EXE: hint }, none, file);
      expect(c.refresh()).toBe("unresolved");
    }
    expect(file).not.toHaveBeenCalled();
  });

  it.each(["bin", "codex"])("npm 全局安装只选原生程序，兼容 %s 目录", folder => {
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
    const vendor = "D:\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-" + arch + "\\vendor\\";
    const exe = vendor + triple + "\\" + folder + "\\codex.exe";
    const file = vi.fn((p: string) => p === exe ? p : null);
    const c = createLocalCodexBinary("win32", { APPDATA: "D:\\Roaming" }, none, file);
    expect(c.refresh()).toBe("npm");
    expect(c.binary()).toBe(exe);
    expect(file.mock.calls.every(([p]) => p.endsWith("\\codex.exe"))).toBe(true);
  });

  it("非 Windows 完全沿用原有解析", () => {
    const file = vi.fn((p: string) => p);
    for (const platform of ["linux", "darwin"] as const) {
      const c = createLocalCodexBinary(platform, env, none, file);
      c.refresh();
      expect(c.binary()).toBe("codex");
    }
    expect(file).not.toHaveBeenCalled();
  });
});
