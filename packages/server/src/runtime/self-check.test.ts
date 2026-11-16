// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { fts5TrigramAvailable, openDatabase, probeSqliteFeatures } from "../db/index.ts";
import { StartupCheckError, nodeVersionOk, parseNodeVersion, sqliteProblems, startupProblems } from "./self-check.ts";

describe("启动自检", () => {
  it("Node 版本按 package.json engines 的 24.15 判断", () => {
    expect(parseNodeVersion("v26.1.0")).toEqual({ major: 26, minor: 1 });
    expect(parseNodeVersion("abc")).toBeNull();
    expect(nodeVersionOk("24.15.0")).toBe(true);
    expect(nodeVersionOk("24.16.1")).toBe(true);
    expect(nodeVersionOk("v26.0.0")).toBe(true);
    expect(nodeVersionOk("24.14.9")).toBe(false);
    expect(nodeVersionOk("22.20.0")).toBe(false);
    expect(nodeVersionOk("not-a-version")).toBe(false);
    expect(nodeVersionOk(process.versions.node)).toBe(true);
  });

  it("全部满足时没有问题；不满足的每项一句话", () => {
    expect(startupProblems({ nodeVersion: "26.1.0", fts5: true, trigram: true, git: { ok: true, message: "2.45.0" } })).toEqual([]);
    const problems = startupProblems({ nodeVersion: "24.1.0", fts5: false, trigram: false, git: { ok: false, message: "需要 git 2.38 以上，当前是 2.30.0" } });
    expect(problems).toEqual([
      "需要 Node 24.15 以上，当前是 24.1.0",
      "Node 自带的 SQLite 没有 FTS5，换用官方构建的 Node",
      "git 不可用：需要 git 2.38 以上，当前是 2.30.0",
    ]);
    const err = new StartupCheckError(problems);
    expect(err.message).toContain("启动自检没有通过");
    expect(err.message).toContain("  - 需要 Node 24.15 以上");
    expect(err.problems).toBe(problems);
  });

  it("trigram 分词器（m3-spec 4.3）：有 FTS5 没有 trigram 时单说一句；本机的 Node 两项都有", () => {
    expect(startupProblems({ nodeVersion: "26.1.0", fts5: true, trigram: false, git: { ok: true, message: "2.45.0" } })).toEqual([
      "Node 自带的 SQLite 不支持 trigram 分词，换用官方构建的 Node",
    ]);
    expect(sqliteProblems({ fts5: true, trigram: false })).toEqual(["Node 自带的 SQLite 不支持 trigram 分词，换用官方构建的 Node"]);
    expect(sqliteProblems({ fts5: false, trigram: false })).toEqual(["Node 自带的 SQLite 没有 FTS5，换用官方构建的 Node"]);
    expect(sqliteProblems({ fts5: true, trigram: true })).toEqual([]);
    expect(probeSqliteFeatures()).toEqual({ fts5: true, trigram: true });
    const db = openDatabase(":memory:");
    try {
      expect(fts5TrigramAvailable(db)).toBe(true);
    } finally {
      db.close();
    }
  });
});
