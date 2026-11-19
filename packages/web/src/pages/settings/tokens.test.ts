// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → API 令牌（m5-spec 第 5 节）：有效期、状态、名字的核对、配对码、给各个程序的命令，
// 请求的路径和请求体（假的 fetch，不连网），事件来了列表重新拉。
import { describe, expect, it } from "vitest";
import type { ApiToken } from "@opendots/contracts";
import { createApiClient } from "../../api/client.ts";
import { planCacheOps } from "../../api/cacheUpdates.ts";
import { qk } from "../../api/keys.ts";
import { acceptCreated, pairingOf, tokenCalls } from "../../api/tokens.ts";
import { stored, tokenView } from "../../test/fixtures.ts";
import {
  DEFAULT_EXPIRY,
  EXPIRY_CHOICES,
  claimCommands,
  clientCommands,
  commandTypeText,
  countdown,
  displayCode,
  expiresAtFor,
  msLeft,
  pairCommands,
  tokenFileOf,
  tokenNameIssue,
  tokenState,
} from "./tokens.ts";

describe("有效期和状态", () => {
  it("7 天、30 天、90 天（默认）、1 年、永不", () => {
    expect(EXPIRY_CHOICES).toEqual(["7d", "30d", "90d", "1y", "never"]);
    expect(DEFAULT_EXPIRY).toBe("90d");
    const now = Date.parse("2026-11-19T00:00:00.000Z");
    expect(expiresAtFor("7d", now)).toBe("2026-11-26T00:00:00.000Z");
    expect(expiresAtFor("1y", now)).toBe("2027-11-19T00:00:00.000Z");
    expect(expiresAtFor("never", now)).toBeNull();
  });
  it("吊销的算吊销；没吊销但过了到期时间的算过期", () => {
    expect(tokenState(tokenView())).toBe("active");
    expect(tokenState(tokenView({ status: "pending" }))).toBe("pending");
    expect(tokenState(tokenView({ expired: true }))).toBe("expired");
    expect(tokenState(tokenView({ status: "revoked", expired: true }))).toBe("revoked");
  });
});

describe("名字（第 5.1 节，和 core 的核对一样）", () => {
  const tokens = [tokenView({ name: "CI 脚本" }), tokenView({ name: "旧的", status: "revoked" })];
  it("要填、最多 60 字（按字算）、没有换行和控制字符、在没吊销的里不重名", () => {
    expect(tokenNameIssue("  ", tokens)).toBe("要填名字");
    expect(tokenNameIssue("字".repeat(60), tokens)).toBeNull();
    expect(tokenNameIssue("字".repeat(61), tokens)).toBe("名字最多 60 字");
    expect(tokenNameIssue("两\n行", tokens)).toBe("名字不能有换行和控制字符");
    expect(tokenNameIssue("分\u2028隔", tokens)).toBe("名字不能有换行和控制字符");
    expect(tokenNameIssue("CI 脚本", tokens)).toBe("已经有一个没吊销的令牌叫这个名字");
    // 吊销了的名字可以再用；首尾空白去掉再比
    expect(tokenNameIssue(" 旧的 ", tokens)).toBeNull();
    expect(tokenNameIssue("带 空格 的名字", tokens)).toBeNull();
  });
});

describe("配对码和命令（第 5.3、5.9 节）", () => {
  it("XXXX-XXXX-XXXX 显示，倒计时按秒", () => {
    expect(displayCode("ABCD-EFGH-JKLM")).toBe("ABCD-EFGH-JKLM");
    expect(displayCode("abcdefghjklm")).toBe("ABCD-EFGH-JKLM");
    expect(countdown(300_000)).toBe("5:00");
    expect(countdown(59_001)).toBe("1:00");
    expect(countdown(9_000)).toBe("0:09");
    expect(msLeft("2026-11-19T00:05:00.000Z", Date.parse("2026-11-19T00:06:00.000Z"))).toBe(0);
  });

  it("小程序领取、接到 Claude Code 和 Codex 的命令和 pair 打印的一字不差（路径用服务端给的），服务名固定 opendots", () => {
    const shim = { nodePath: "/usr/bin/node", scriptPath: "/opt/opendots-mcp.mjs", clientsDir: "/home/u/.config/opendots/clients", platform: "linux" };
    expect(pairCommands("ABCD-EFGH-JKLM", "http://127.0.0.1:7787", shim)).toEqual([
      { shell: null, text: '"/usr/bin/node" "/opt/opendots-mcp.mjs" pair ABCD-EFGH-JKLM --url http://127.0.0.1:7787' },
    ]);
    const c = clientCommands("tok_1", shim);
    // 和服务端 shim-location.test.ts 里 nextStepCommands 按同一组路径拼出来的一样
    expect(c.claude).toEqual([
      "claude mcp remove --scope user opendots",
      'claude mcp add --scope user opendots -- "/usr/bin/node" "/opt/opendots-mcp.mjs" --token-file "/home/u/.config/opendots/clients/tok_1.json"',
    ]);
    expect(c.codex).toEqual([
      "codex mcp remove opendots",
      'codex mcp add opendots -- "/usr/bin/node" "/opt/opendots-mcp.mjs" --token-file "/home/u/.config/opendots/clients/tok_1.json"',
    ]);
  });

  it("Windows：令牌文件用反斜杠；领取的命令分 PowerShell（开头加 &）和 cmd 两条", () => {
    const shim = { nodePath: "C:\\Program Files\\OpenDots\\node.exe", scriptPath: "C:\\Program Files\\OpenDots\\opendots-mcp.mjs", clientsDir: "C:\\Users\\u\\AppData\\Roaming\\OpenDots\\clients", platform: "win32" };
    expect(tokenFileOf("tok_1", shim)).toBe("C:\\Users\\u\\AppData\\Roaming\\OpenDots\\clients\\tok_1.json");
    const pair = pairCommands("ABCD-EFGH-JKLM", "http://127.0.0.1:7787", shim);
    expect(pair).toEqual([
      { shell: "powershell", text: '& "C:\\Program Files\\OpenDots\\node.exe" "C:\\Program Files\\OpenDots\\opendots-mcp.mjs" pair ABCD-EFGH-JKLM --url http://127.0.0.1:7787' },
      { shell: "cmd", text: '"C:\\Program Files\\OpenDots\\node.exe" "C:\\Program Files\\OpenDots\\opendots-mcp.mjs" pair ABCD-EFGH-JKLM --url http://127.0.0.1:7787' },
    ]);
    expect(clientCommands("tok_1", shim).claude[1]).toBe(
      'claude mcp add --scope user opendots -- "C:\\Program Files\\OpenDots\\node.exe" "C:\\Program Files\\OpenDots\\opendots-mcp.mjs" --token-file "C:\\Users\\u\\AppData\\Roaming\\OpenDots\\clients\\tok_1.json"',
    );
  });

  it("老的后台没给路径：写成尖括号", () => {
    expect(pairCommands("ABCD-EFGH-JKLM", "http://127.0.0.1:7787", null)[0]!.text).toBe('"<node>" "<opendots-mcp.mjs>" pair ABCD-EFGH-JKLM --url http://127.0.0.1:7787');
    expect(clientCommands("tok_1").codex[1]).toBe('codex mcp add opendots -- "<node>" "<opendots-mcp.mjs>" --token-file "<配置目录>/clients/tok_1.json"');
  });

  it("其他程序自己领取：POST /api/v1/api-tokens/claim，请求体 {code}；令牌不放进地址；Windows 给 PowerShell 和 cmd 能跑的写法", () => {
    const [cmd] = claimCommands("ABCD-EFGH-JKLM", "http://localhost:7787", null);
    expect(cmd!.text).toBe('curl -X POST http://localhost:7787/api/v1/api-tokens/claim -H "Content-Type: application/json" -d \'{"code":"ABCD-EFGH-JKLM"}\'');
    expect(cmd!.text).not.toContain("token=");
    const win = claimCommands("ABCD-EFGH-JKLM", "http://localhost:7787", { nodePath: "n", scriptPath: "s", clientsDir: "c", platform: "win32" });
    expect(win).toEqual([
      {
        shell: "powershell",
        text: 'Invoke-RestMethod -Method Post -Uri http://localhost:7787/api/v1/api-tokens/claim -ContentType "application/json" -Body \'{"code":"ABCD-EFGH-JKLM"}\'',
      },
      { shell: "cmd", text: 'curl.exe -X POST http://localhost:7787/api/v1/api-tokens/claim -H "Content-Type: application/json" --data-raw "{\\"code\\":\\"ABCD-EFGH-JKLM\\"}"' },
    ]);
  });

  it("操作记录里的命令种类写成人话，认不出的原样", () => {
    expect(commandTypeText("dot.message.send")).toBe("给 Dot 发消息");
    expect(commandTypeText("something.new")).toBe("something.new");
  });
});

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeApi(reply: (s: Sent) => unknown) {
  const sent: Sent[] = [];
  const fetchFn = (async (input: string, init?: RequestInit) => {
    const s: Sent = {
      url: input,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(s);
    return new Response(JSON.stringify(reply(s)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { api: createApiClient({ fetch: fetchFn, newCommandId: () => "cmd_web_1" }), sent };
}

describe("请求（假的 fetch）", () => {
  it("新建是命令（带 commandId），响应里的配对码只记在这个标签页的内存里", async () => {
    const { api, sent } = fakeApi(() => ({
      commandId: "cmd_web_1",
      sequence: 7,
      result: { tokenId: "tok_9" },
      pairingCode: "ABCD-EFGH-JKLM",
      pairingExpiresAt: "2026-11-19T00:05:00.000Z",
    }));
    const res = await tokenCalls.create(api, { name: "CI", scope: "read", expiresAt: null });
    expect(sent[0]).toMatchObject({ url: "/api/v1/api-tokens", method: "POST", body: { name: "CI", scope: "read", expiresAt: null, commandId: "cmd_web_1" } });
    expect(acceptCreated(res)).toBe("tok_9");
    expect(pairingOf("tok_9")).toEqual({ code: "ABCD-EFGH-JKLM", expiresAt: "2026-11-19T00:05:00.000Z" });
    // 被拒（result 为 null）时什么都不记
    expect(acceptCreated({ commandId: "x", sequence: 0, result: null, pairingCode: null, pairingExpiresAt: null })).toBeNull();
  });

  it("重新生成配对码不是命令；吊销是命令；吊销网页会话是 DELETE（编号放在 Idempotency-Key 头里）", async () => {
    const { api, sent } = fakeApi((s) =>
      s.url.endsWith("/pairing-code") ? { tokenId: "tok_9", pairingCode: "ZZZZ-YYYY-XXXX", pairingExpiresAt: "2026-11-19T00:10:00.000Z" } : { ok: true },
    );
    const p = await tokenCalls.pairingCode(api, "tok_9");
    expect(p.pairingCode).toBe("ZZZZ-YYYY-XXXX");
    await tokenCalls.revoke(api, "tok_9");
    await tokenCalls.revokeWebSession(api, "ab12cd34ef56ab12");
    await tokenCalls.activity(api, "tok_9");
    await tokenCalls.webSessions(api);
    await tokenCalls.list(api);
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      "POST /api/v1/api-tokens/tok_9/pairing-code",
      "POST /api/v1/api-tokens/tok_9/revoke",
      "DELETE /api/v1/web-sessions/ab12cd34ef56ab12",
      "GET /api/v1/api-tokens/tok_9/activity",
      "GET /api/v1/web-sessions",
      "GET /api/v1/api-tokens",
    ]);
    expect(sent[0]!.body).toEqual({});
    expect(sent[1]!.body).toEqual({ commandId: "cmd_web_1" });
    expect(sent[2]!.headers["idempotency-key"]).toBe("cmd_web_1");
  });
});

describe("事件（第 5.5 节）", () => {
  it("api_token.updated：令牌列表和这个令牌的操作记录重新拉（列表上有服务端算的字段），不再整个缓存重拉", () => {
    const payload: ApiToken = { ...tokenView(), tokenHash: null };
    expect(planCacheOps(stored({ type: "api_token.updated", payload }))).toEqual([
      { op: "invalidate", key: qk.apiTokens() },
      { op: "invalidate", key: qk.apiTokenActivity("tok_1") },
    ]);
  });
});
