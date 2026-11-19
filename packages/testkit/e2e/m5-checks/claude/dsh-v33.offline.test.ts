// SPDX-License-Identifier: GPL-3.0-or-later
// V33（m5-spec 17.1、5.10）：dsh 读不读用户级的 MCP 配置。可选：dsh（0.2.2-rc.1）不在、或者不能用 `unshare -rn` 时跳过。
// dsh 的位置用 OPENDOTS_DSH_BIN 指定（lib/bin.js），默认是 acp 验证时装的 /tmp/opendots-acp-spike/dsh。
// 只发 ACP 的 initialize、session/new，不调模型。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DSH_TESTED_VERSION } from "../../../../adapter-acp/src/dsh.ts";

const HERE = import.meta.dirname;
const DSH_BIN = process.env.OPENDOTS_DSH_BIN ?? "/tmp/opendots-acp-spike/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js";

function inNetns(argv: string[], timeoutMs = 120_000) {
  return spawnSync("unshare", ["-rn", "sh", "-c", 'ip link set lo up && exec "$@"', "sh", ...argv], {
    encoding: "utf8",
    timeout: timeoutMs,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp/m5chk-dsh-v33-node-home", LANG: "C.UTF-8", OPENDOTS_DSH_BIN: DSH_BIN, M5CHK_CLAUDE_OUT: "/tmp/m5chk-claude-out/vitest" },
    maxBuffer: 16 * 1024 * 1024,
  });
}

function skipReason(): string | null {
  if (process.platform !== "linux") return "not linux";
  if (!fs.existsSync(DSH_BIN)) return `dsh not found at ${DSH_BIN}`;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(DSH_BIN), "..", "package.json"), "utf8")) as { version?: string };
    if (pkg.version !== DSH_TESTED_VERSION) return `dsh ${pkg.version} is not ${DSH_TESTED_VERSION}`;
  } catch {
    return "cannot read dsh package.json";
  }
  const probe = inNetns(["node", "-e", "const n=Object.keys(require('os').networkInterfaces());process.exit(n.every(x=>x==='lo')?0:3)"], 30_000);
  if (probe.status !== 0) return `cannot use an isolated network namespace (unshare -rn): ${probe.stderr || probe.status}`;
  return null;
}

const reason = skipReason();

describe.skipIf(reason !== null)(`m5 checks, dsh ${DSH_TESTED_VERSION}${reason ? ` — skipped: ${reason}` : ""}`, () => {
  it("V33 用户自己跑 dsh 时 ~/.dsh/cordis.patch.yml 里的 MCP 会启动；照 OpenDots 的方式（私有 DSH_HOME）启动时不会", () => {
    const r = spawnResult();
    expect(r.defaultHome.sessionNew).toBe(true);
    expect(r.defaultHome.userEntryStarted).toBe(true);
    expect(r.opendotsLaunch.sessionNew).toBe(true);
    expect(r.opendotsLaunch.privateHomeEntryStarted).toBe(true);
    expect(r.opendotsLaunch.userEntryStarted).toBe(false);
  });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function spawnResult(): any {
  const r = inNetns(["node", path.join(HERE, "check-v33-dsh-user-mcp.ts")], 180_000);
  const line = String(r.stdout)
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("M5CHK-RESULT "));
  if (!line) throw new Error(`no result line (status ${r.status})\n${String(r.stderr).slice(-3000)}`);
  const res = JSON.parse(line.slice("M5CHK-RESULT ".length));
  if (!res.ok) throw new Error(res.error);
  return res;
}
