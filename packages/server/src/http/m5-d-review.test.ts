// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块对抗审查的回归测试（HTTP 这一侧）：
// - D-HTTP-1：管理档令牌能用两个探测接口（试搜、列远程 MCP 的工具）：Origin 只核网页的请求；
// - D-HTTP-2：令牌限流先于一切准备工作：第 61 条起 429，不再跑 git、加密之类；
// - D-MCP-2：小程序 + 真的 /mcp：服务端回 id:null 的错误（请求体太大）时，换成这个请求的 id。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runShim, type ShimIo } from "../cli/mcp-shim.ts";
import { API, tokenHarness, type TokenHarness } from "./m5-d-harness.ts";
import { BASE } from "./test-helpers.ts";

const open: TokenHarness[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.svc.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
async function harness(over: Parameters<typeof tokenHarness>[0] = {}): Promise<TokenHarness> {
  const h = await tokenHarness(over);
  open.push(h);
  return h;
}

describe("D-HTTP-1：管理档令牌调探测接口", () => {
  it("POST /info/search-test：过了认证和档位，交给处理函数（来源不存在 404），不是 403", async () => {
    const h = await harness();
    const { token } = await h.activeToken("admin");
    const res = await h.bearer("POST", `${API}/info/search-test`, token, { body: { sourceId: "src_none", query: "q" } });
    const v = (await res.json()) as { error?: { code: string; message: string } };
    expect(v.error?.message).not.toBe("Origin 不被允许");
    expect(res.status).toBe(404);
  });

  it("POST /info/mcp-servers/:id/tools：同上", async () => {
    const h = await harness();
    const { token } = await h.activeToken("admin");
    const res = await h.bearer("POST", `${API}/info/mcp-servers/mcp_none/tools`, token, { body: {} });
    const v = (await res.json()) as { error?: { code: string; message: string } };
    expect(v.error?.message).not.toBe("Origin 不被允许");
    expect(res.status).toBe(404);
  });

  it("可操作档、只读档的令牌照旧 403（要管理档）；网页不带 Origin 照旧 403", async () => {
    const h = await harness();
    for (const [scope, msg] of [
      ["read", "这个令牌是只读的"],
      ["operate", "这个令牌没有管理权限"],
    ] as const) {
      const { token } = await h.activeToken(scope);
      const res = await h.bearer("POST", `${API}/info/search-test`, token, { body: { sourceId: "src_none", query: "q" } });
      expect(res.status, scope).toBe(403);
      expect(((await res.json()) as { error: { message: string } }).error.message).toBe(msg);
    }
    // 带令牌又带 Origin（浏览器里的网页）照旧 403
    const { token } = await h.activeToken("admin");
    expect((await h.bearer("POST", `${API}/info/search-test`, token, { origin: BASE, body: { sourceId: "src_none", query: "q" } })).status).toBe(403);
    // 网页会话：Origin 规则不变
    expect((await h.request("POST", `${API}/info/search-test`, { origin: null, body: { sourceId: "src_none", query: "q" } })).status).toBe(403);
    expect((await h.request("POST", `${API}/info/search-test`, { body: { sourceId: "src_none", query: "q" } })).status).toBe(404);
  });
});

describe("D-HTTP-2：限流之后不该再有副作用", () => {
  it("project.create：第 61 条起 429，probeProject（跑 git）只调 60 次", async () => {
    let probes = 0;
    const h = await harness({
      probeProject: async () => {
        probes++;
        return { isGitRepo: false, defaultBranch: "main" };
      },
    });
    const { token } = await h.activeToken("admin");
    const statuses: number[] = [];
    for (let i = 0; i < 70; i++) {
      const res = await h.bearer("POST", `${API}/projects`, token, { body: { commandId: `p${i}`, name: `项目${i}`, rootPath: `/tmp/review-d-nonexistent-${i}` } });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    expect(probes).toBe(60);
  });
});

describe("D-MCP-2：小程序 + 真的 /mcp", () => {
  it("请求体超过 4 MB：/mcp 回 413 且 id:null，小程序换成这个请求的 id（42）回给客户端", async () => {
    const h = await harness();
    const { token, tokenId } = await h.activeToken("operate");
    const dir = mkdtempSync(join(tmpdir(), "m5-d-review-e2e-"));
    dirs.push(dir);
    const file = join(dir, "tok.json");
    writeFileSync(file, JSON.stringify({ version: 1, url: BASE, tokenId, token }), { mode: 0o600 });
    const big = "x".repeat(4 * 1024 * 1024 + 10);
    const line = JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "opendots_dot_send", arguments: { dotId: "dot_1", text: big } } });
    const out: string[] = [];
    const err: string[] = [];
    const shimIo: ShimIo = {
      argv: ["--token-file", file],
      env: { XDG_CONFIG_HOME: join(dir, "cfg"), TMPDIR: tmpdir() },
      platform: "linux",
      home: dir,
      stdin: Readable.from([`${line}\n`]),
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => err.push(s) },
      fetch: ((url: string | URL | Request, init?: RequestInit) => Promise.resolve(h.app.request(String(url), init))) as typeof fetch,
      nodePath: "/x/node",
      scriptPath: "/x/opendots-mcp.mjs",
    };
    expect(await runShim(shimIo)).toBe(0);
    const msgs = out
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: unknown; error?: { message: string } });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.error?.message).toContain("请求体太大");
    expect(msgs[0]!.id).toBe(42);
  });
});
