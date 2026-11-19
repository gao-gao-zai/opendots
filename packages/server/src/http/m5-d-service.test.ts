// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块：令牌服务的 SQLite 接线（最后使用时间、最近的命令、网页会话）、令牌文件目录的拒绝读取、
// 看门狗的到期提醒规则（m5-spec 5.1、5.7、5.9、5.11）。
import { DEFAULT_SETTINGS, ids, type ApiToken } from "@opendots/contracts";
import { CoreSim } from "@opendots/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { denyReadPaths } from "../runtime/env.ts";
import { masterKeyConfigDir } from "../runtime/master-key.ts";
import { InMemoryActivityTracker } from "../watchdog/activity.ts";
import { evaluateWatchdog, watchdogCommand } from "../watchdog/rules.ts";
import { apiTokenFires } from "../watchdog/rules-api-token.ts";
import { clientTokenDir as shimClientTokenDir, shimConfigDir } from "../cli/mcp-shim.ts";
import { clientTokenDenyEntries, clientTokenDirOf, denyReadWithClientTokens, sqliteReceiptLister, sqliteTokenUsage, sqliteWebSessionAdmin, webSessionId } from "./api-tokens.ts";
import type { Paths } from "../types.ts";

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
function db(): Db {
  const d = openDatabase(":memory:");
  dbs.push(d);
  return d;
}

describe("SQLite 接线", () => {
  it("最后使用时间：api_token_usage 一个令牌一行，覆盖写", () => {
    const d = db();
    const u = sqliteTokenUsage(d);
    expect(u.read("tok_a")).toBeNull();
    u.write("tok_a", "2026-01-01T00:00:00.000Z");
    u.write("tok_a", "2026-01-01T00:01:00.000Z");
    expect(u.read("tok_a")).toBe("2026-01-01T00:01:00.000Z");
    expect(d.get<{ n: number }>("SELECT count(*) AS n FROM api_token_usage")?.n).toBe(1);
  });

  it("最近的命令：按编号范围查回执（前缀边界：tok_a 不匹配 tok_ab），新的在前，最多 50 条，带拒绝原因", () => {
    const d = db();
    const put = (id: string, status: string, at: string, error: string | null = null) =>
      d.run("INSERT INTO command_receipts (command_id, command_type, status, result_sequence, result_json, error, accepted_at) VALUES (?, 'dot.message.send', ?, NULL, NULL, ?, ?)", id, status, error, at);
    for (let i = 0; i < 55; i++) put(ids.clientApiCommand("tok_a", `c${String(i).padStart(2, "0")}`), "accepted", `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`);
    put(ids.clientMcpCommand("tok_a", "m"), "rejected", "2026-01-01T00:01:00.000Z", JSON.stringify({ code: "forbidden", message: "这个令牌是只读的" }));
    put(ids.apiTokenClaim("tok_ab"), "accepted", "2026-01-01T00:02:00.000Z");
    put("cmd:test:1", "accepted", "2026-01-01T00:03:00.000Z");
    const list = sqliteReceiptLister(d).list("tok_a", 50);
    expect(list).toHaveLength(50);
    expect(list[0]).toEqual({ commandId: "cmd:ext:tok_a:mcp:m", commandType: "dot.message.send", status: "rejected", at: "2026-01-01T00:01:00.000Z", error: { code: "forbidden", message: "这个令牌是只读的" } });
    expect(list.every((r) => r.commandId.startsWith("cmd:ext:tok_a:"))).toBe(true);
    expect(sqliteReceiptLister(d).list("tok_ab", 50).map((r) => r.commandId)).toEqual(["cmd:ext:tok_ab:claim"]);
    // 走主键
    const plan = d.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT command_id FROM command_receipts WHERE command_id >= 'a' AND command_id < 'b'");
    expect(plan.map((p) => p.detail).join()).toMatch(/USING (INDEX|PRIMARY KEY|COVERING INDEX)/);
  });

  it("网页会话：只列没过期的，按哈希删；列表编号是再算一次哈希的前 16 位", () => {
    const d = db();
    const ins = (h: string, exp: string) => d.run("INSERT INTO web_sessions VALUES (?, '2026-01-01T00:00:00.000Z', ?, '2026-01-01T00:00:00.000Z')", h, exp);
    ins("h1", "2026-02-01T00:00:00.000Z");
    ins("h2", "2025-01-01T00:00:00.000Z");
    const a = sqliteWebSessionAdmin(d);
    expect(a.list("2026-01-02T00:00:00.000Z").map((s) => s.sessionHash)).toEqual(["h1"]);
    a.delete("h1");
    expect(a.list("2026-01-02T00:00:00.000Z")).toEqual([]);
    expect(webSessionId("h1")).toMatch(/^[0-9a-f]{16}$/);
    expect(webSessionId("h1")).not.toBe(webSessionId("h2"));
  });
});

describe("令牌文件的目录在拒绝读取清单里（5.9）", () => {
  const paths: Paths = {
    dataDir: "/data",
    dbFile: "/data/opendots.db",
    worktreesDir: "/data/worktrees",
    outputsDir: "/data/outputs",
    reportsDir: "/data/reports",
    emptyHooksDir: "/data/empty-hooks",
    masterKeyFile: "/keys/master.key",
    logsDir: "/data/logs",
    tmpDir: "/data/tmp",
    memoryDir: "/data/memory",
  };

  it("<配置目录>/clients：和小程序算的一样，各平台都是；不管主密钥放在哪", () => {
    for (const [platform, env] of [
      ["linux", { XDG_CONFIG_HOME: "/xdg" }],
      ["linux", {}],
      ["darwin", {}],
      ["win32", { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }],
    ] as const) {
      const home = platform === "win32" ? "C:\\Users\\u" : "/home/u";
      expect(shimConfigDir(env, platform, home)).toBe(masterKeyConfigDir({ env, platform, home }));
      expect(shimClientTokenDir(env, platform, home)).toBe(clientTokenDirOf({ env, platform, home }));
    }
    expect(clientTokenDenyEntries({ env: { XDG_CONFIG_HOME: "/xdg" }, platform: "linux", home: "/home/u" })).toEqual([{ path: "/xdg/opendots/clients", kind: "dir" }]);
    const base = { paths, home: "/home/u", codexHome: null, env: { XDG_CONFIG_HOME: "/xdg" }, platform: "linux" as const };
    expect(denyReadPaths(base)).not.toContain("/xdg/opendots/clients");
    const withTokens = denyReadWithClientTokens(base);
    expect(withTokens).toContain("/xdg/opendots/clients");
    expect(withTokens).toEqual([...denyReadPaths(base), "/xdg/opendots/clients"]);
  });
});

describe("看门狗的到期提醒（5.11）", () => {
  const T = Date.parse("2026-01-01T00:00:00.000Z");
  const DAY = 24 * 3600_000;
  const token = (over: Partial<ApiToken>): ApiToken => ({
    id: "tok_a",
    name: "a",
    scope: "read",
    status: "active",
    expiresAt: new Date(T + 30 * DAY).toISOString(),
    createdAt: new Date(T).toISOString(),
    claimedAt: new Date(T).toISOString(),
    revokedAt: null,
    tokenHash: "h",
    ...over,
  });
  const fires = (tokens: ApiToken[], nowMs: number) => {
    const out: unknown[] = [];
    const view = { find: (c: string, w: Record<string, unknown>) => (c === "apiTokens" ? tokens.filter((t) => t.status === w.status) : []), get: () => null } as never;
    apiTokenFires(view, { nowMs, settings: DEFAULT_SETTINGS, activity: new InMemoryActivityTracker() }, (f) => out.push(f));
    return out;
  };

  it("有效期不短于 14 天的，到期前 7 天起发，版本是到期时间；短于 14 天、永不过期、已过期、不是 active 的不发", () => {
    const exp = T + 30 * DAY;
    expect(fires([token({})], exp - 7 * DAY - 1)).toEqual([]);
    expect(fires([token({})], exp - 7 * DAY)).toEqual([{ rule: "api_token_expiring", objectId: "tok_a", version: exp, repeat: null }]);
    expect(fires([token({})], exp - 1)).toHaveLength(1);
    expect(fires([token({})], exp)).toEqual([]);
    expect(fires([token({ expiresAt: new Date(T + 13 * DAY).toISOString() })], T + 12 * DAY)).toEqual([]);
    expect(fires([token({ expiresAt: new Date(T + 14 * DAY).toISOString() })], T + 7 * DAY)).toHaveLength(1);
    expect(fires([token({ expiresAt: null })], exp - DAY)).toEqual([]);
    expect(fires([token({ status: "revoked" })], exp - DAY)).toEqual([]);
    expect(fires([token({ status: "pending" })], exp - DAY)).toEqual([]);
  });

  it("接进 evaluateWatchdog；命令编号带到期时间，同一个到期时间只发一次（core 端重复的编号不再处理）", () => {
    const s = new CoreSim("2026-01-01T00:00:00.000Z");
    const id = (s.run("user", { type: "api_token.create", payload: { name: "月票", scope: "read", expiresAt: new Date(T + 30 * DAY).toISOString() } }).result as { tokenId: string }).tokenId;
    s.run("client", { type: "api_token.claim", payload: { tokenId: id, tokenHash: "f".repeat(64) } }, ids.apiTokenClaim(id));
    const now = T + 24 * DAY;
    const all = evaluateWatchdog(s.state, { nowMs: now, settings: DEFAULT_SETTINGS, activity: new InMemoryActivityTracker() }).filter((f) => f.rule === "api_token_expiring");
    expect(all).toHaveLength(1);
    const cmd = watchdogCommand(all[0]!, new Date(now).toISOString());
    expect(cmd.commandId).toBe(ids.watchdog("api_token_expiring", id, T + 30 * DAY));
    s.advance(24 * DAY);
    expect(s.run("watchdog", cmd.body, cmd.commandId).events.map((e) => e.type)).toEqual(["watchdog.fired", "notification.updated"]);
    expect(s.state.find("notifications", { kind: "api_token_expiring" })).toHaveLength(1);
  });
});
