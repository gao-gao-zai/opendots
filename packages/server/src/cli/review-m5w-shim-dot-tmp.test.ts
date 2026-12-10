// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（里程碑 5，D 块的小程序 × A 块的 Dot 目录 × E2 的搬家）：小程序 opendots-mcp 发现自己的 TMPDIR 在某个 OpenDots
// 数据目录的私有临时目录下就拒绝启动（m5-spec 5.10 第 3 点："前提是 Agent、Dot 的 app-server 的 TMPDIR 就是私有临时目录"）。
// Codex 大脑的 Dot 的 app-server 的 TMPDIR 是 `<数据目录>/dots/<dotId>/codex/tmp`（第 2.13 节，dot-driver.ts 下发）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { inPrivateTmp } from "./mcp-shim.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("review-m5w：小程序认得 Dot 的私有临时目录", () => {
  test("数据目录搬到别处（指针文件，不是 OPENDOTS_DATA_DIR、不是 ~/.opendots）：Codex Dot 的 app-server 的 TMPDIR 也要认出来", () => {
    const root = mkdtempSync(join(tmpdir(), "review-m5w-shim-"));
    roots.push(root);
    const home = join(root, "home");
    const dataDir = join(root, "moved", "opendots-data");
    mkdirSync(home, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "opendots.db"), "");
    const agentTmp = join(dataDir, "tmp", "agents", "agt_1");
    const dotTmp = join(dataDir, "dots", "dot_00000000-0000-7000-8000-000000000001", "codex", "tmp");
    mkdirSync(agentTmp, { recursive: true });
    mkdirSync(dotTmp, { recursive: true });
    // Codex 只给 stdio MCP 子进程 HOME、LANG、PATH、TMPDIR（V15）。
    const env = (t: string) => ({ HOME: home, PATH: "/usr/bin", TMPDIR: t });
    expect({ agent: inPrivateTmp(env(agentTmp), process.platform, home), dot: inPrivateTmp(env(dotTmp), process.platform, home) }).toEqual({ agent: true, dot: true });
  });

  test("默认数据目录 ~/.opendots：Codex Dot 的 app-server 的 TMPDIR 也要认出来", () => {
    const root = mkdtempSync(join(tmpdir(), "review-m5w-shim-"));
    roots.push(root);
    const home = join(root, "home");
    const dataDir = join(home, ".opendots");
    const dotTmp = join(dataDir, "dots", "dot_00000000-0000-7000-8000-000000000001", "codex", "tmp");
    mkdirSync(dotTmp, { recursive: true });
    writeFileSync(join(dataDir, "opendots.db"), "");
    expect(inPrivateTmp({ HOME: home, PATH: "/usr/bin", TMPDIR: dotTmp }, process.platform, home)).toBe(true);
  });
});
