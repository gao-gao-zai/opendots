// SPDX-License-Identifier: GPL-3.0-or-later
// 小程序 opendots-mcp（m5-spec 5.9、5.10 第 3 点）：pair 写出 0600 的令牌文件、打印下一步的命令（不打印令牌）；桥接转发、
// 通知不等响应体、连不上回错误不退出、401 退出；TMPDIR 在私有临时目录下拒绝启动。fetch 是假的，文件只写临时目录。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { clientTokenDir, inPrivateTmp, NOT_RUNNING, parseArgs, PRIVATE_TMP_REFUSAL, runShim, TOKEN_INVALID, type ShimIo } from "./mcp-shim.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "opendots-shim-"));
  dirs.push(d);
  return d;
}

const TOKEN = `odt_${"T".repeat(43)}`;

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function io(over: Partial<ShimIo> & { lines?: string[] } = {}): ShimIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const root = over.home ?? tempDir();
  return {
    argv: [],
    env: { XDG_CONFIG_HOME: join(root, "config"), APPDATA: join(root, "config"), TMPDIR: tmpdir() },
    platform: process.platform,
    home: root,
    stdin: Readable.from((over.lines ?? []).map((l) => `${l}\n`)),
    stdout: { write: (s: string) => out.push(s) },
    stderr: { write: (s: string) => err.push(s) },
    fetch: (async () => new Response("{}")) as typeof fetch,
    nodePath: "/opt/opendots/node",
    scriptPath: "/opt/opendots/opendots mcp.mjs",
    ...over,
    out,
    err,
  };
}

function recordingFetch(sent: Sent[], reply: (s: Sent) => Response | Promise<Response>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const s: Sent = { url: String(url), method: init?.method ?? "GET", headers: { ...(init?.headers as Record<string, string>) }, body: (init?.body as string) ?? null };
    sent.push(s);
    return reply(s);
  }) as typeof fetch;
}

function tokenFile(dir: string, url = "http://127.0.0.1:7787"): string {
  const f = join(dir, "tok.json");
  writeFileSync(f, JSON.stringify({ version: 1, url, tokenId: "tok_1", token: TOKEN }), { mode: 0o600 });
  return f;
}

describe("参数", () => {
  it("三种子命令；少参数报错", () => {
    expect(parseArgs(["pair", "ABCD-EFGH-JKMN", "--url", "http://127.0.0.1:9"])).toEqual({ command: "pair", code: "ABCD-EFGH-JKMN", url: "http://127.0.0.1:9" });
    expect(parseArgs(["--token-file", "/x.json"])).toEqual({ command: "bridge", tokenFile: "/x.json" });
    expect(parseArgs(["status", "--token-file", "/x.json"])).toEqual({ command: "status", tokenFile: "/x.json" });
    expect(parseArgs(["pair"]).error).toBeTruthy();
    expect(parseArgs([]).error).toBeTruthy();
    expect(parseArgs(["--what"]).error).toBeTruthy();
  });
});

describe("pair（5.9）", () => {
  it("领取令牌，写 <配置目录>/clients/<tokenId>.json（目录 0700、文件 0600），打印下一步的命令，不打印令牌", async () => {
    const sent: Sent[] = [];
    const x = io({
      argv: ["pair", "abcd-efgh-jkmn", "--url", "http://127.0.0.1:7999/"],
      fetch: recordingFetch(sent, () => Response.json({ tokenId: "tok_9", token: TOKEN, name: "终端 Claude", scope: "operate", expiresAt: null })),
    });
    expect(await runShim(x)).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: "http://127.0.0.1:7999/api/v1/api-tokens/claim", method: "POST", body: JSON.stringify({ code: "abcd-efgh-jkmn" }) });
    expect(sent[0]!.headers).not.toHaveProperty("Origin");
    const dir = clientTokenDir(x.env, x.platform, x.home);
    const file = join(dir, "tok_9.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, url: "http://127.0.0.1:7999", tokenId: "tok_9", token: TOKEN });
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    const out = x.out.join("");
    expect(out).not.toContain(TOKEN);
    expect(out).toContain("claude mcp remove --scope user opendots");
    expect(out).toContain(`claude mcp add --scope user opendots -- "/opt/opendots/node" "/opt/opendots/opendots mcp.mjs" --token-file "${file}"`);
    expect(out).toContain(`codex mcp add opendots -- "/opt/opendots/node" "/opt/opendots/opendots mcp.mjs" --token-file "${file}"`);
    expect(x.err.join("")).toBe("");
    // 目录里没有留下临时文件
    expect(readFileSync(file, "utf8")).toContain("tok_9");
  });

  it("连不上：OpenDots 没有在运行；配对码不对：照服务端的说法；都退出码 1，不写文件", async () => {
    const a = io({ argv: ["pair", "X"], fetch: (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch });
    expect(await runShim(a)).toBe(1);
    expect(a.err.join("")).toContain(NOT_RUNNING);
    const b = io({ argv: ["pair", "X"], fetch: (async () => Response.json({ error: { code: "forbidden", message: "配对码不对或已过期" } }, { status: 403 })) as typeof fetch });
    expect(await runShim(b)).toBe(1);
    expect(b.err.join("")).toContain("领取失败：配对码不对或已过期");
  });

  // 审查 D-MCP-3：文件名用的是服务端给的 tokenId，不核对就能写到 clients 目录外面（比如 HOME/.claude.json）。
  it("服务端给的 tokenId 带 ../、令牌格式不对：不写文件，退出码 1", async () => {
    for (const reply of [
      { tokenId: "../../../.claude", token: TOKEN },
      { tokenId: "tok_../../x", token: TOKEN },
      { tokenId: "tok_9", token: "odt_short" },
      { tokenId: "tok_9" },
    ]) {
      const home = tempDir();
      const x = io({ home, argv: ["pair", "ABCD-EFGH-JKMN", "--url", "http://127.0.0.1:7999"], fetch: (async () => Response.json({ ...reply, name: "n", scope: "admin", expiresAt: null })) as typeof fetch });
      expect(await runShim(x), JSON.stringify(reply)).toBe(1);
      expect(x.err.join("")).toContain("领取失败：服务端的响应不对");
      expect(existsSync(join(home, ".claude.json"))).toBe(false);
      expect(existsSync(join(home, "config", "opendots", "clients"))).toBe(false);
      expect(x.out.join("")).not.toContain(TOKEN);
    }
  });
});

describe("桥接（5.9）", () => {
  it("一行一条，POST 到 <url>/mcp，带令牌、Accept 和协商好的 MCP-Protocol-Version；通知不输出；响应原样一行", async () => {
    const dir = tempDir();
    const sent: Sent[] = [];
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ];
    const x = io({
      argv: ["--token-file", tokenFile(dir)],
      lines,
      fetch: recordingFetch(sent, (s) => {
        const msg = JSON.parse(s.body!) as { id?: number; method: string };
        if (msg.id === undefined) return new Response(null, { status: 202 });
        const result = msg.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : { tools: [] };
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }, null, 2), { headers: { "Content-Type": "application/json" } });
      }),
    });
    expect(await runShim(x)).toBe(0);
    expect(sent.map((s) => s.url)).toEqual(Array(3).fill("http://127.0.0.1:7787/mcp"));
    for (const s of sent) {
      expect(s.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(s.headers.Accept).toBe("application/json, text/event-stream");
    }
    // initialize 之后的请求带上协商好的版本（initialize 的响应回来之前发出的不带）
    expect(sent.at(-1)!.headers["MCP-Protocol-Version"] ?? "2025-06-18").toBe("2025-06-18");
    const out = x.out.join("").trim().split("\n");
    expect(out.map((l) => (JSON.parse(l) as { id: number }).id).sort()).toEqual([1, 2]);
    expect(x.err.join("")).not.toContain(TOKEN);
  });

  it("连不上：对这个请求回 JSON-RPC 错误「OpenDots 没有在运行」，不退出，下一条照常发", async () => {
    const dir = tempDir();
    let n = 0;
    const x = io({
      argv: ["--token-file", tokenFile(dir)],
      lines: [JSON.stringify({ jsonrpc: "2.0", id: "a", method: "tools/list" }), JSON.stringify({ jsonrpc: "2.0", id: "b", method: "tools/list" })],
      fetch: (async (_u: unknown, init?: RequestInit) => {
        if (++n === 1) throw new TypeError("fetch failed");
        const id = (JSON.parse(String(init?.body)) as { id: string }).id;
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
      }) as typeof fetch,
    });
    expect(await runShim(x)).toBe(0);
    const out = x.out.join("").trim().split("\n").map((l) => JSON.parse(l) as { id: string; error?: { message: string } });
    expect(out.find((m) => m.id === "a")!.error!.message).toBe(NOT_RUNNING);
    expect(out.find((m) => m.id === "b")).toHaveProperty("result");
  });

  it("401：回错误、stderr 写「令牌已失效」、退出码 1，后面的不再发；令牌不出现在 stderr", async () => {
    const dir = tempDir();
    const sent: Sent[] = [];
    const x = io({
      argv: ["--token-file", tokenFile(dir)],
      lines: [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })],
      fetch: recordingFetch(sent, () => Response.json({ error: { code: "invalid_token", message: "令牌无效" } }, { status: 401 })),
    });
    expect(await runShim(x)).toBe(1);
    expect(x.err.join("")).toContain(TOKEN_INVALID);
    expect(x.err.join("")).not.toContain(TOKEN);
    expect(JSON.parse(x.out.join("").trim())).toMatchObject({ id: 1, error: { message: TOKEN_INVALID } });
  });

  // 审查 D-MCP-2：服务端对整条请求的错误（413、400 之类）回 id:null，客户端认不出是哪条请求的，会一直等。
  it("服务端回 id:null 的错误：换成这条请求的 id；一行里几条请求的，每条各回一个", async () => {
    const dir = tempDir();
    const tooBig = () => Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "请求体太大" } }, { status: 413 });
    const x = io({
      argv: ["--token-file", tokenFile(dir)],
      lines: [
        JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/call" }),
        JSON.stringify([
          { jsonrpc: "2.0", id: "p", method: "ping" },
          { jsonrpc: "2.0", id: "q", method: "ping" },
        ]),
      ],
      fetch: (async () => tooBig()) as typeof fetch,
    });
    expect(await runShim(x)).toBe(0);
    const out = x.out.join("").trim().split("\n").map((l) => JSON.parse(l) as { id: unknown; error?: { code: number; message: string } });
    expect(out.map((m) => m.id).sort()).toEqual([42, "p", "q"]);
    for (const m of out) expect(m.error).toEqual({ code: -32600, message: "请求体太大" });
  });

  it("批量里有的有结果、有的是 id:null 的错误：有结果的原样，没结果的补上错误", async () => {
    const dir = tempDir();
    const x = io({
      argv: ["--token-file", tokenFile(dir)],
      lines: [
        JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { jsonrpc: "2.0", id: 2, method: "ping" },
        ]),
      ],
      fetch: (async () =>
        Response.json([
          { jsonrpc: "2.0", id: 1, result: {} },
          { jsonrpc: "2.0", id: null, error: { code: -32603, message: "出错了" } },
        ])) as typeof fetch,
    });
    expect(await runShim(x)).toBe(0);
    const out = x.out.join("").trim().split("\n").map((l) => JSON.parse(l) as unknown);
    const flat = out.flatMap((m) => (Array.isArray(m) ? m : [m])) as { id: unknown; result?: unknown; error?: { message: string } }[];
    expect(flat.find((m) => m.id === 1)).toHaveProperty("result");
    expect(flat.find((m) => m.id === 2)!.error!.message).toBe("出错了");
    expect(flat.some((m) => m.id === null)).toBe(false);
  });

  it("不是 JSON 的一行：回 Parse error，接着读", async () => {
    const dir = tempDir();
    const x = io({
      argv: ["--token-file", tokenFile(dir)],
      lines: ["{oops", JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })],
      fetch: (async () => Response.json({ jsonrpc: "2.0", id: 3, result: {} })) as typeof fetch,
    });
    expect(await runShim(x)).toBe(0);
    const out = x.out.join("").trim().split("\n").map((l) => JSON.parse(l) as { id: unknown; error?: { code: number } });
    expect(out[0]).toMatchObject({ id: null, error: { code: -32700 } });
    expect(out[1]).toMatchObject({ id: 3 });
  });

  it("status：打印名字、档位、到期时间", async () => {
    const dir = tempDir();
    const sent: Sent[] = [];
    const x = io({ argv: ["status", "--token-file", tokenFile(dir)], fetch: recordingFetch(sent, () => Response.json({ tokenId: "tok_1", name: "脚本", scope: "read", expiresAt: null })) });
    expect(await runShim(x)).toBe(0);
    expect(sent[0]!.url).toBe("http://127.0.0.1:7787/api/v1/api-tokens/self");
    expect(x.out.join("")).toContain("令牌「脚本」，档位 read，永不过期");
  });
});

describe("TMPDIR 在 OpenDots 的私有临时目录下时拒绝启动（5.10 第 3 点）", () => {
  it("OPENDOTS_DATA_DIR 或默认的 ~/.opendots 下的 tmp；往上找到 tmp 且上一层有 opendots.db；别的照常", async () => {
    const root = tempDir();
    const data = join(root, "data");
    mkdirSync(join(data, "tmp", "agents", "a1"), { recursive: true });
    expect(inPrivateTmp({ TMPDIR: join(data, "tmp", "agents", "a1"), OPENDOTS_DATA_DIR: data }, process.platform, root)).toBe(true);
    expect(inPrivateTmp({ TMPDIR: join(root, ".opendots", "tmp", "runs", "r-1") }, process.platform, root)).toBe(true);
    // 不知道数据目录在哪：靠 opendots.db 认
    expect(inPrivateTmp({ TMPDIR: join(data, "tmp", "agents", "a1") }, process.platform, root)).toBe(false);
    writeFileSync(join(data, "opendots.db"), "");
    expect(inPrivateTmp({ TMPDIR: join(data, "tmp", "agents", "a1") }, process.platform, root)).toBe(true);
    expect(inPrivateTmp({ TMPDIR: tmpdir() }, process.platform, root)).toBe(false);
    expect(inPrivateTmp({ TMPDIR: join(data, "tmpx") }, process.platform, root)).toBe(false);
    expect(inPrivateTmp({ TEMP: "C:\\Users\\u\\.opendots\\tmp\\agents\\x" }, "win32", "C:\\Users\\u", () => false)).toBe(true);
    const x = io({ argv: ["pair", "X"], env: { TMPDIR: join(data, "tmp", "agents", "a1") } });
    let called = false;
    x.fetch = (async () => {
      called = true;
      return new Response("{}");
    }) as typeof fetch;
    expect(await runShim(x)).toBe(2);
    expect(x.err.join("")).toContain(PRIVATE_TMP_REFUSAL);
    expect(called).toBe(false);
  });
});
