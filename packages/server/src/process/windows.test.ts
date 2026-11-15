// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 的部分在这里跑不了，只测纯逻辑：环境变量、握手、编译命令、命令行。
import { describe, expect, it } from "vitest";
import { ODJOB_SOURCE } from "./odjob-source.ts";
import { windowsSplit, windowsJoin } from "./quote.ts";
import { ODJOB_CMDLINE_VAR, ODJOB_UNSET_VAR, compileCommand, jobName, odjobEnv, parseHandshake } from "./windows.ts";

describe("odjob 的环境变量", () => {
  it("变量名不区分大小写去重，补上运行时需要的系统变量并记下要删掉的", () => {
    const env = odjobEnv({ Path: "C:\\x", PATH: "C:\\y", FOO: "1" }, { SystemRoot: "C:\\Windows", windir: "C:\\Windows", OTHER: "z" }, "a.exe b");
    expect(env).toEqual({
      PATH: "C:\\y",
      FOO: "1",
      SystemRoot: "C:\\Windows",
      windir: "C:\\Windows",
      [ODJOB_CMDLINE_VAR]: "a.exe b",
      [ODJOB_UNSET_VAR]: "SystemRoot\nwindir",
    });
  });

  it("spec 里已经有的系统变量不删", () => {
    const env = odjobEnv({ SYSTEMROOT: "C:\\Win" }, { SystemRoot: "C:\\Windows", windir: "C:\\Windows" }, "a.exe");
    expect(env.SYSTEMROOT).toBe("C:\\Win");
    expect(env[ODJOB_UNSET_VAR]).toBe("windir");
  });

  it("保留的变量名不能出现在 spec 里", () => {
    expect(() => odjobEnv({ opendots_odjob_cmdline: "x" }, {}, "a.exe")).toThrow();
  });
});

describe("odjob 的握手", () => {
  it("解析成功和失败两种", () => {
    expect(parseHandshake("ODJOB1 ok 4242 2026-11-15T10:00:00.1234567Z")).toEqual({ ok: true, pid: 4242, createdAt: "2026-11-15T10:00:00.1234567Z" });
    expect(parseHandshake("ODJOB1 err 2 CreateProcess failed")).toEqual({ ok: false, code: 2, message: "CreateProcess failed" });
    expect(parseHandshake("hello")).toBeNull();
  });

  it("Job 名按实例和进程编号起", () => {
    expect(jobName("abcd1234", "prc_1")).toBe("Local\\opendots-abcd1234-prc_1");
  });
});

describe("编译 odjob", () => {
  it("用系统自带的 PowerShell 5.1 和 -EncodedCommand", () => {
    const c = compileCommand({ SystemRoot: "C:\\Windows" }, "C:\\data dir\\bin\\o'j.cs", "C:\\data dir\\bin\\oj.exe");
    expect(c.file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    const i = c.args.indexOf("-EncodedCommand");
    const script = Buffer.from(c.args[i + 1]!, "base64").toString("utf16le");
    expect(script).toContain("Add-Type -Path 'C:\\data dir\\bin\\o''j.cs' -OutputAssembly 'C:\\data dir\\bin\\oj.exe' -OutputType ConsoleApplication");
  });

  it("源码里有 D-168 要求的设置，没有 BREAKAWAY_OK 和 UI 限制", () => {
    expect(ODJOB_SOURCE).toContain("KILL_ON_JOB_CLOSE = 0x2000");
    expect(ODJOB_SOURCE).toContain("0x20012");
    expect(ODJOB_SOURCE).toContain("CREATE_SUSPENDED");
    expect(ODJOB_SOURCE).not.toMatch(/0x800u|BREAKAWAY_OK =|BasicUIRestrictions/);
    // C# 5：不能有字符串插值。
    expect(ODJOB_SOURCE).not.toMatch(/\$"/);
  });

  it("交给 CreateProcessW 的命令行按 CommandLineToArgvW 拆回来不变", () => {
    const argv = ["C:\\Program Files\\nodejs\\node_modules\\@openai\\codex\\codex.exe", "app-server", "-c", 'windows.sandbox="elevated"', "C:\\path with space\\"];
    expect(windowsSplit(windowsJoin(argv))).toEqual(argv);
  });
});
