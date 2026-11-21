// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 的部分在这里跑不了，只测纯逻辑：环境变量、握手、编译命令、odjob kill 的参数、命令行。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ODJOB_SOURCE } from "./odjob-source.ts";
import { windowsSplit, windowsJoin } from "./quote.ts";
import { ODJOB_CMDLINE_VAR, ODJOB_CSC_FLAGS, ODJOB_UNSET_VAR, compileCommand, cscCandidates, jobName, killArgs, odjobEnv, parseHandshake } from "./windows.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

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

describe("odjob kill 的参数（审查 odjob-escaped-after-root-exit、WIN-04）", () => {
  it("给了根进程就带上进程号和握手里的创建时间；形状不对的不带", () => {
    const name = "Local\\opendots-k-prc_1";
    expect(killArgs(name)).toEqual(["kill", name]);
    expect(killArgs(name, { pid: 4242, createdAt: "2026-11-15T10:00:00.1234567Z" })).toEqual(["kill", name, "4242", "2026-11-15T10:00:00.1234567Z"]);
    for (const bad of [{ pid: 0, createdAt: "t" }, { pid: -1, createdAt: "t" }, { pid: 1.5, createdAt: "t" }, { pid: 2 ** 32, createdAt: "t" }, { pid: 1, createdAt: "" }, { pid: 1, createdAt: "a b" }]) {
      expect(killArgs(name, bad)).toEqual(["kill", name]);
    }
  });

  it("odjob 认 2 个或 4 个参数的 kill，创建时间按 \"o\" 格式解析（和握手写的一样）", () => {
    expect(ODJOB_SOURCE).toContain(`(args.Length == 2 || args.Length == 4) && args[0] == "kill"`);
    expect(ODJOB_SOURCE).toContain(`DateTime.TryParseExact(args[3], "o", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out t)`);
    expect(ODJOB_SOURCE).toContain(`DateTime.FromFileTimeUtc(created).ToString("o")`);
  });

  it("根进程退出后：拿它当找跳出 Job 的后代的起点，句柄等 KillTree 做完再关", () => {
    const run = ODJOB_SOURCE.slice(ODJOB_SOURCE.indexOf("static int Run("), ODJOB_SOURCE.indexOf("static int Kill("));
    const kill = run.indexOf("KillTree(job, (uint)pi.pid, created, out why)");
    expect(kill).toBeGreaterThan(0);
    expect(run.indexOf("CloseHandle(pi.hProcess)")).toBeGreaterThan(kill);
    expect(ODJOB_SOURCE).toContain("if (rootPid != 0 && rootCreated != 0 && !known.ContainsKey(rootPid)) known[rootPid] = rootCreated;");
    // odjob kill：创建时间对得上才用
    expect(ODJOB_SOURCE).toContain("if (rootPid != 0 && (rootCreated == 0 || CreationTime(rootPid) != rootCreated)) rootPid = 0;");
  });
});

describe("编译 odjob（开发版现编；审查 add-type-path-wildcard）", () => {
  it("直接跑 .NET Framework 4 自带的 csc.exe，先找 64 位的", () => {
    expect(cscCandidates({ SystemRoot: "C:\\Windows" })).toEqual(["C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe", "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe"]);
    expect(cscCandidates({ SYSTEMROOT: "D:\\Win" })[0]).toBe("D:\\Win\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe");
  });

  it("参数数组，工作目录是数据目录的 bin，命令行里只有文件名：路径里的 [ ]、空格、引号都进不了命令行", () => {
    const dir = "C:\\data [1] o'k\\bin";
    const c = compileCommand("C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe", dir, "odjob-0123abcd-ff00.cs", "odjob-0123abcd-ff00.exe");
    expect(c).toEqual({
      file: "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
      args: [...ODJOB_CSC_FLAGS, "/out:odjob-0123abcd-ff00.exe", "odjob-0123abcd-ff00.cs"],
      cwd: dir,
    });
    expect(c.args.join(" ")).not.toMatch(/[[\]'\\]|Add-Type|-OutputAssembly/);
    expect(ODJOB_CSC_FLAGS).toEqual(["/nologo", "/noconfig", "/langversion:5", "/target:exe", "/platform:anycpu", "/optimize+", "/codepage:65001", "/utf8output"]);
    // 文件名不是我们拼的那种就不编
    expect(() => compileCommand("csc.exe", dir, "a b.cs", "x.exe")).toThrow();
    expect(() => compileCommand("csc.exe", dir, "x.cs", "..\\x[1].exe")).toThrow();
  });

  it("build-windows.ps1 编 odjob.exe 用的是同一份 csc 参数，不再用 Add-Type；仓库路径用 -LiteralPath", () => {
    const ps1 = readFileSync(join(REPO, "scripts", "package", "build-windows.ps1"), "utf8");
    const m = /\$odjobCscFlags = @\(([^)]*)\)/.exec(ps1);
    expect(m).not.toBeNull();
    expect([...m![1]!.matchAll(/'([^']*)'/g)].map((x) => x[1])).toEqual([...ODJOB_CSC_FLAGS]);
    expect(ps1).toContain(`Invoke-Checked $csc ($odjobCscFlags + @("/out:$(Join-Path $exeDir 'odjob.exe')", (Join-Path $csDir 'odjob.cs')))`);
    expect(ps1).not.toMatch(/^\s*Add-Type/m);
    expect(ps1).toContain("$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\\..')).Path");
    expect(ps1).toContain("Set-Location -LiteralPath $repo");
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
