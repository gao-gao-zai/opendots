// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { sameCommand } from "./pgroup.ts";
import { aliveIn, collectTree, parseProcStat, parsePsTable, type ProcInfo } from "./proctable.ts";
import { DEFAULT_STRIP, envStageArgs } from "./linux.ts";
import { parseProcCgroup } from "./cgroup.ts";

describe("进程表", () => {
  it("解析 /proc/<pid>/stat（进程名里有空格和括号）", () => {
    const line = "1234 (my (weird) name) S 1 1234 1234 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 98765 1000 100 18446744073709551615";
    expect(parseProcStat(line)).toEqual({ pid: 1234, state: "S", ppid: 1, pgid: 1234, startTicks: 98765 });
  });

  it("解析 ps 的输出", () => {
    expect(parsePsTable("  10     1    10 Ss\n  11    10    10 R+\n")).toEqual([
      { pid: 10, ppid: 1, pgid: 10, state: "S" },
      { pid: 11, ppid: 10, pgid: 10, state: "R" },
    ]);
  });

  it("按进程组和父进程号找出整棵树，僵尸不算活着", () => {
    const procs: ProcInfo[] = [
      { pid: 1, ppid: 0, pgid: 1, state: "S" },
      { pid: 100, ppid: 1, pgid: 100, state: "S" }, // 根
      { pid: 101, ppid: 100, pgid: 100, state: "S" },
      { pid: 102, ppid: 100, pgid: 102, state: "S" }, // 另开了会话
      { pid: 103, ppid: 102, pgid: 102, state: "Z" },
      { pid: 104, ppid: 1, pgid: 100, state: "S" }, // 孤儿，还在进程组里
      { pid: 200, ppid: 1, pgid: 200, state: "S" }, // 别人的
    ];
    const tree = collectTree(procs, [100], 100);
    expect([...tree].sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104]);
    expect(aliveIn(procs, tree).sort((a, b) => a - b)).toEqual([100, 101, 102, 104]);
    expect([...collectTree(procs, [], 100)].sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104]);
  });

  it("按命令行核对：Linux 比参数列表，macOS 比拼起来的一行", () => {
    expect(sameCommand(["/bin/sh", "-c", "a b"], "/bin/sh -c 'a b'", "linux")).toBe(true);
    expect(sameCommand(["/bin/sh", "-c", "a"], "/bin/sh -c 'a b'", "linux")).toBe(false);
    expect(sameCommand(["/bin/sh -c a b"], "/bin/sh -c 'a b'", "darwin")).toBe(true);
  });
});

describe("Linux 包装", () => {
  it("取 cgroup v2 的路径", () => {
    expect(parseProcCgroup("12:pids:/x\n0::/system.slice/a.scope\n")).toBe("/system.slice/a.scope");
    expect(parseProcCgroup("1:name=systemd:/x\n")).toBeNull();
  });

  it("env 那一段：去掉包装加进来的变量，spec 里有的显式设回去", () => {
    expect(envStageArgs(DEFAULT_STRIP, { PATH: "/bin", PWD: "/w" }, ["/usr/bin/codex", "app-server"])).toEqual([
      "-u",
      "INVOCATION_ID",
      "-u",
      "OLDPWD",
      "-u",
      "SHLVL",
      "-u",
      "_",
      "--",
      "PWD=/w",
      "/usr/bin/codex",
      "app-server",
    ]);
    expect(() => envStageArgs([], {}, ["/a=b/x"])).toThrow();
  });
});
