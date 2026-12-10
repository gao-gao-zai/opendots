// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { buildPlatformStatusSummary } from "./driver.ts";
import type { ReadStore } from "../types.ts";
import { localInstallHints } from "./install-hints.ts";

describe("轻量助手平台自检摘要", () => {
  it("只输出自检白名单和沙箱事实，不包含用户消息、令牌、完整配置或密钥", () => {
    const sensitive = { secret: "DO_NOT_EXPOSE", messages: ["PRIVATE_MESSAGE"], token: "PRIVATE_TOKEN" };
    const store = { find: () => [] } as unknown as ReadStore;
    const out = buildPlatformStatusSummary({ store, preset: "read_only", sandboxed: false, sandboxStatus: { mode: "none", available: false, reason: "Windows" }, platform: "win32", systemChecks: {
      ...sensitive,
      checks: { node: { version: "26.13.1", ok: true }, sqlite: { version: "3.50", fts5: true, trigram: true }, git: { version: "git version 2.50", ok: true } },
      codexWindowsSandbox: { mode: "auto", effective: "mxc", readiness: "ready", probeOk: true, probeMessage: "DO_NOT_EXPOSE", setupInProgress: false },
    } });
    expect(out).toContain("Node: 26.13.1");
    expect(out).toContain("FTS5=true");
    expect(out).toContain("实际=mxc");
    expect(out).not.toContain("DO_NOT_EXPOSE");
    expect(out).not.toContain("PRIVATE_MESSAGE");
    expect(out).not.toContain("PRIVATE_TOKEN");
  });
  it("只复用仓库已核实的本机安装说明，不给未核实系统命令", () => {
    const win = localInstallHints("win32").join("\n");
    expect(win).toContain("npm install -g @openai/codex");
    expect(win).toContain("codex.exe");
    expect(win).not.toContain("apt-get");
    const linux = localInstallHints("linux").join("\n");
    expect(linux).toContain("bubblewrap");
    expect(linux).not.toContain("curl ");
  });
});
