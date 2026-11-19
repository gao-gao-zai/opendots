// SPDX-License-Identifier: GPL-3.0-or-later
// 审查 E2-HTTP-4：设了 OPENDOTS_DATA_DIR 的网页搬家以后，同进程重启的那一轮还报来源 env（下次启动还是环境变量说了算），
// 检查接着提醒要改它。main.ts 一导入就跑，所以把 main.ts 里定来源的那一步提成 nextRoundSource 单测。
import { expect, it } from "vitest";
import { checkTarget } from "./check.ts";
import { nextRoundSource } from "./startup.ts";

it("同一个数据目录重启：来源照旧", () => {
  for (const source of ["env", "pointer", "default"] as const) {
    expect(nextRoundSource({ source, dataDir: "/data/a" }, "/data/a", { OPENDOTS_DATA_DIR: source === "env" ? "/data/a" : undefined }, "linux")).toBe(source);
  }
  expect(nextRoundSource({ source: "env", dataDir: "C:\\Data\\A" }, "c:/data/a", { OPENDOTS_DATA_DIR: "C:\\Data\\A" }, "win32")).toBe("env");
});

it("搬到了新目录：设了 OPENDOTS_DATA_DIR 还是 env，没设的是指针", () => {
  expect(nextRoundSource({ source: "env", dataDir: "/data/a" }, "/data/b", { OPENDOTS_DATA_DIR: "/data/a" }, "linux")).toBe("env");
  expect(nextRoundSource({ source: "default", dataDir: "/home/u/.opendots" }, "/data/b", {}, "linux")).toBe("pointer");
  expect(nextRoundSource({ source: "pointer", dataDir: "/data/b" }, "/data/c", { OPENDOTS_DATA_DIR: "" }, "linux")).toBe("pointer");
});

it("搬完以后再检查：来源是 env 就接着警告 env_source", () => {
  const source = nextRoundSource({ source: "env", dataDir: "/data/a" }, "/data/b", { OPENDOTS_DATA_DIR: "/data/a" }, "linux");
  const r = checkTarget({
    target: "/data/c",
    dataDir: "/data/b",
    source,
    projects: [],
    worktrees: [],
    allowedDirs: [],
    configDir: "/cfg",
    masterKeyFile: "/cfg/master.key",
    denyRead: [],
    env: {},
    platform: "linux",
    sizes: { total: 0, parts: [], files: 0, longestRelPath: 0 },
    exists: (p) => (p === "/data" ? "dir" : "missing"),
    statfs: () => ({ type: 0xef53, bsize: 4096, bavail: 1024 * 1024 * 1024 }),
    access: () => undefined,
  });
  expect(r.warnings.map((w) => w.code)).toContain("env_source");
});
