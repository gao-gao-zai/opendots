// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractStripTop, listTree } from "./archive.ts";
import { run } from "./exec.ts";
import { checkSourceArchiveList } from "./package-check.ts";

// 只允许已审阅的合成凭据和本地 HTTPS 夹具。文件内新增的其他值仍逐个检查。
const fixtures = new Set([
  "packages/server/src/dot/memory-d1.test.ts:f0776c5eced4efea97fb5e8cbd91cb20dd2574edeec54d8d93ff3b2632aafc04",
  "packages/server/src/info/local/local.test.ts:1a5d44a2dca19669d72edf4c4f1c27c4c1ca4b4408fbb17f6ce4ad452d78ddb3",
  "packages/server/src/info/local/scan.test.ts:1a5d44a2dca19669d72edf4c4f1c27c4c1ca4b4408fbb17f6ce4ad452d78ddb3",
  "packages/server/src/info/testing/tls-fixture.ts:caa317c53d273846086e34e72be2d5c2e746226bb825f8288321f68a72385fde",
  "packages/server/src/remote/clone.test.ts:60a1bd967c577258dea73009553a45e41f3ce4fa83bd5999d5c4ae2391f429c5",
  "packages/testkit/e2e/demo-ui/seed.ts:0924d8d5e21d9bfd91f27526c290646321f55e433b841055da0173c874ddd185",
  "packages/testkit/e2e/m5-checks/codex/v41-v52-misc.ts:63b6fcbac47daa831c8887b9d1e69d2b83f418a8dc5f36a234a158f8f4709bd3",
  "packages/testkit/e2e/ui-preview/seed.ts:0924d8d5e21d9bfd91f27526c290646321f55e433b841055da0173c874ddd185",
  "packages/testkit/e2e/ui-preview/seed.ts:bbaf1379588473bcfeeb4cfeb7342f52b72583e5a79ef1acc2f9bf3a4263849c",
  "packages/testkit/e2e/ui-preview/seed.ts:c2cf5a6936127d21eb5187575d5a93f1d95dc378c75c27bf945128817c55c28f",
  "packages/testkit/test/m4-acp-helpers.ts:e1648ec57b09a6fe67bd829a3a738d70a295cfbed809723aac6d47d65c5d6db0",
  "packages/testkit/test/m4-claude-helpers.ts:e85804af67ddcd5958a8aff5769df8eb4c75d1036c9b19a8fed1cf09fba2ae68",
  "packages/testkit/test/s151-vault-forgot-passphrase.test.ts:025009395e88e57b9970d09455e86df3a06219f894ca347f77e21190de2ae0f1",
  "packages/testkit/test/s23-resume-hardening.test.ts:d9908467981c90ec2d6eee8657795252dcfb93ee853938307ac275e6482e0c56",
  "packages/testkit/test/s27-secret-redaction.test.ts:f5454867b28f8b876c6c6d5a341955aa85d9982c0b14797ffb72d82a41ed15ea",
]);

const credentials = /\b(?:sk-[A-Za-z0-9_-]{28,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s+[a-zA-Z0-9+/=]{40,}[\s\S]{0,16384}?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;

export function sourceContentProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  if (/\b[A-Z]:[\\/]+Users[\\/]+\d{4,}(?:[\\/]|$)/im.test(text)) {
    problems.push("源码包包含本机数字账户目录：" + JSON.stringify(file));
  }
  for (const match of text.matchAll(credentials)) {
    const digest = createHash("sha256").update(match[0]).digest("hex");
    if (!fixtures.has(file + ":" + digest)) {
      problems.push("源码包疑似包含凭据：" + JSON.stringify(file) + "，偏移 " + match.index);
    }
  }
  return problems;
}

// 只处理本次从指定 Git 提交生成的归档。导出规则失效时拒绝分发，不把未检查的归档复制到目标目录。
export async function checkedSourceArchive(repo: string, commit: string, version: string, destination?: string): Promise<number> {
  const { stdout } = await run("git", ["-C", repo, "ls-tree", "-rz", commit]);
  const expected = new Set<string>();
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    if (!/^100(?:644|755) blob /.test(entry)) throw new Error("源码树包含非普通文件，无法安全打包");
    const file = entry.slice(entry.indexOf("\t") + 1);
    if (file !== "docs/交接-2026-11-22.md" && !/^spikes\/(?:[^/]+\/)*logs\//.test(file)) expected.add(file);
  }
  const dir = await mkdtemp(join(destination ?? tmpdir(), "opendots-source-"));
  const top = "opendots-" + version + "-source";
  const archive = join(dir, top + ".tar.gz");
  const source = join(dir, "tree");
  try {
    await run("git", ["-C", repo, "archive", "--format=tar.gz", "--prefix=" + top + "/", "-o", archive, commit]);
    await extractStripTop(archive, source, top);
    const files = await listTree(source);
    const problems = checkSourceArchiveList(files.map((f) => top + "/" + f), version);
    if (problems.length) throw new Error(problems.join("\n"));
    for (const file of files) {
      if (file.endsWith("/")) continue;
      if (!expected.delete(file)) problems.push("源码包存在非预期文件：" + JSON.stringify(file));
      problems.push(...sourceContentProblems(file, await readFile(join(source, file), "utf8")));
    }
    for (const missing of expected) problems.push("源码包遗漏受版本管理的文件：" + JSON.stringify(missing));
    if (problems.length) throw new Error(problems.join("\n"));
    if (destination) await rename(archive, join(destination, top + ".tar.gz"));
    return files.length;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
