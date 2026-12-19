// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "./exec.ts";
import { sourcePathProblem } from "./package-check.ts";
import { checkedSourceArchive, sourceContentProblems } from "./source-archive.ts";

describe("源码分发", () => {
  it.each([".env", "docs/.env.local", ".build-test.json", "cache/credentials.json", "nested/.ssh/config",
    "private/id_ed25519", "a/USER.PFX", "db/data.sqlite-wal", "x/backup.bundle", "spikes/acp/logs/a.txt",
    "docs/交接-2026-11-22.md", "x/../../secret", "x\\name", "a/.env. ", "a/auth.json"])("拒绝 %s", (path) => {
    expect(sourcePathProblem(path)).not.toBeNull();
  });

  it("保留正常夹具，匹配凭据时不输出原文", () => {
    expect(sourcePathProblem("packages/adapter-codex/test/fixtures/replay.ndjson")).toBeNull();
    const sample = "ghp_" + "x".repeat(36);
    const issues = sourceContentProblems("packages/server/src/remote/clone.test.ts", sample);
    expect(issues).toHaveLength(1);
    expect(issues[0]).not.toContain(sample);
    for (const separator of ["\\", "\\\\", "/"]) {
      const local = ["C:", "Users", "12345", "AppData"].join(separator);
      expect(sourceContentProblems("a.md", local)).toHaveLength(1);
    }
    expect(sourceContentProblems("a.md", "%USERPROFILE%\\AppData")).toEqual([]);
    expect(sourceContentProblems("a.md", "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(80) + "\n-----END PRIVATE KEY-----")).toHaveLength(1);
  });

  it("检查提交导出的实际归档，手工移除排除规则或引入凭据都会阻止出包", async () => {
    const temp = await mkdtemp(join(tmpdir(), "od-export-test-"));
    const repo = join(temp, "repo");
    const out = join(temp, "out");
    try {
      await mkdir(repo);
      await mkdir(out);
      const git = (...args: string[]) => run("git", ["-C", repo, ...args]);
      await git("init", "-q");
      const add = async (path: string, text: string) => {
        await mkdir(dirname(join(repo, path)), { recursive: true });
        await writeFile(join(repo, path), text);
      };
      const commit = async () => {
        await git("add", "-f", ".");
        await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
      };
      for (const path of ["LICENSE", "package.json", "pnpm-lock.yaml", "scripts/package/build.ts", "scripts/package/node.json",
        "native/windows/tray/build.sh", "packages/server/src/version.ts", "packages/server/src/builtin/windows-native-source.ts",
        "docs/交接-2026-11-22.md", "spikes/acp/logs/raw.jsonl"]) await add(path, "sample");
      const rules = await readFile(new URL("../../../.gitattributes", import.meta.url), "utf8");
      await add(".gitattributes", rules);
      await commit();
      await checkedSourceArchive(repo, "HEAD", "0.1.0", out);
      expect(await readdir(out)).toEqual(["opendots-0.1.0-source.tar.gz"]);
      await rm(join(out, "opendots-0.1.0-source.tar.gz"));
      await add(".gitattributes", "");
      await commit();
      await expect(checkedSourceArchive(repo, "HEAD", "0.1.0", out)).rejects.toThrow(/私有交接文档/);
      await add(".gitattributes", rules + "\n/README.md export-ignore\n");
      await add("README.md", "sample");
      await commit();
      await expect(checkedSourceArchive(repo, "HEAD", "0.1.0", out)).rejects.toThrow(/遗漏受版本管理的文件/);
      await add(".gitattributes", rules);
      await add("README.md", "sk-" + "a".repeat(40));
      await commit();
      await expect(checkedSourceArchive(repo, "HEAD", "0.1.0", out)).rejects.toThrow(/疑似包含凭据/);
      expect(await readdir(out)).toEqual([]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
