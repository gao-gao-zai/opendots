// SPDX-License-Identifier: GPL-3.0-or-later
// 本机没有 Codex 的判断（m4-spec 第 10 节，审查补的用例）：工作目录不在了也是 ENOENT，那是真的失败，不算"跳过：没有沙箱"。
import { mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isCodexMissing } from "./checks.ts";

describe("没有 Codex 的判断（审查）", () => {
  it("程序在、工作目录不在：不算没有 Codex", async () => {
    const err = await new Promise<NodeJS.ErrnoException>((resolve) => {
      const c = spawn(process.execPath, ["-e", "0"], { cwd: "/nonexistent-review-d-dir" });
      c.once("error", resolve);
    });
    expect(err.code).toBe("ENOENT");
    expect(isCodexMissing(err)).toBe(false);
  });

  it("程序不在：算没有 Codex；给了工作目录而它不在时不算；找不到命令的错误算；别的错误不算", async () => {
    const dir = mkdtempSync(join(tmpdir(), "od-nocodex-"));
    try {
      const err = await new Promise<NodeJS.ErrnoException>((resolve) => {
        const c = spawn(join(dir, "codex-not-here"), ["sandbox"], { cwd: dir });
        c.once("error", resolve);
      });
      expect(err.code).toBe("ENOENT");
      expect(isCodexMissing(err)).toBe(true);
      expect(isCodexMissing(err, dir)).toBe(true);
      expect(isCodexMissing(err, join(dir, "gone"))).toBe(false);
      expect(isCodexMissing(Object.assign(new Error("找不到命令：codex"), { name: "CommandNotFoundError" }), dir)).toBe(true);
      // 不是 spawn 报的 ENOENT（比如写输出文件）
      expect(isCodexMissing(Object.assign(new Error("ENOENT"), { code: "ENOENT", syscall: "open", path: join(dir, "x") }))).toBe(false);
      expect(isCodexMissing(new Error("EMFILE"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
