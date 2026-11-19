// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 D 块：外部程序令牌的决策函数（m5-spec 5.1～5.3、5.6、5.7、5.11）。令牌的新建、领取、吊销；actor=client 的入口核对
// （令牌、档位、路由固定的字段、每一个不许改的字段）；request.respond 只能回答提问；外部程序派 Agent 照 Dot 的批准规则；
// 送进 Dot 的话带 via_client、正文转义；到期提醒。
import {
  API_TOKEN_SCOPE_RANK,
  CommandBody,
  CommandRejected,
  type Command,
  CLIENT_COMMAND_SCOPE,
  COMMAND_ROUTES,
  ids,
  type ApiTokenScope,
  type CommandBodyInput,
  type CommandType,
} from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { Draft, MemoryState } from "../src/index.ts";
import { checkClientCommand } from "../src/handlers/api-token.ts";
import { CoreSim } from "../src/testing.ts";
import { setup } from "./regress/helpers.ts";

const HASH = (n: number) => n.toString(16).padStart(64, "0");
let hashNo = 0;

function createToken(s: CoreSim, scope: ApiTokenScope, extra: { name?: string; expiresAt?: string | null } = {}): string {
  const r = s.run("user", { type: "api_token.create", payload: { name: extra.name ?? `脚本${++hashNo}`, scope, expiresAt: extra.expiresAt ?? null } });
  return (r.result as { tokenId: string }).tokenId;
}

function claim(s: CoreSim, tokenId: string, hash = HASH(++hashNo)) {
  return s.try("client", { type: "api_token.claim", payload: { tokenId, tokenHash: hash } }, ids.apiTokenClaim(tokenId));
}

function activeToken(s: CoreSim, scope: ApiTokenScope, extra: { name?: string; expiresAt?: string | null } = {}): string {
  const id = createToken(s, scope, extra);
  const r = claim(s, id);
  if (!r.ok) throw new Error(`领取失败：${r.message}`);
  return id;
}

let cmdNo = 0;
function asClient(s: CoreSim, tokenId: string, body: CommandBodyInput, clientId = `c${++cmdNo}`) {
  return s.try("client", body, ids.clientApiCommand(tokenId, clientId));
}

describe("令牌本身（5.1、5.3、5.11）", () => {
  it("新建是 pending、没有哈希；名字去掉首尾空白，不能空、不能有控制字符、不超过 60 字，在没吊销的令牌里唯一", () => {
    const s = new CoreSim();
    const id = createToken(s, "read", { name: "  我的脚本 " });
    const t = s.get("apiTokens", id);
    expect(t).toMatchObject({ name: "我的脚本", scope: "read", status: "pending", tokenHash: null, claimedAt: null, revokedAt: null, expiresAt: null });
    expect(id.startsWith("tok_")).toBe(true);
    const bad = (name: string) => s.try("user", { type: "api_token.create", payload: { name, scope: "read" } });
    expect(bad("   ")).toMatchObject({ ok: false, code: "bad_request" });
    expect(bad("换\n行")).toMatchObject({ ok: false, code: "bad_request" });
    expect(bad("tab\there")).toMatchObject({ ok: false, code: "bad_request" });
    expect(bad("我的脚本")).toMatchObject({ ok: false, code: "conflict" });
    // 吊销了的名字可以再用
    s.run("user", { type: "api_token.revoke", payload: { tokenId: id } });
    expect(bad("我的脚本").ok).toBe(true);
  });

  it("到期时间要晚于现在，存成规范的 ISO", () => {
    const s = new CoreSim();
    expect(s.try("user", { type: "api_token.create", payload: { name: "a", scope: "read", expiresAt: "2025-12-31T00:00:00Z" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", { type: "api_token.create", payload: { name: "a", scope: "read", expiresAt: "明天" } })).toMatchObject({ ok: false, code: "bad_request" });
    const id = createToken(s, "read", { expiresAt: "2026-02-01T08:00:00+08:00" });
    expect(s.get("apiTokens", id).expiresAt).toBe("2026-02-01T00:00:00.000Z");
  });

  it("新建、改名、吊销只认网页（actor=user）：外部程序哪一档都不行，Dot 也不行（令牌不能造令牌）", () => {
    const s = new CoreSim();
    const admin = activeToken(s, "admin");
    expect(asClient(s, admin, { type: "api_token.create", payload: { name: "x", scope: "admin" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(asClient(s, admin, { type: "api_token.update", payload: { tokenId: admin, name: "y" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(asClient(s, admin, { type: "api_token.revoke", payload: { tokenId: admin } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("dot", { type: "api_token.create", payload: { name: "x", scope: "admin" } }, "cmd:dot:x:1:0")).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("runtime", { type: "api_token.revoke", payload: { tokenId: admin } })).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("领取：pending → active，记哈希和时间，收件箱一条 api_token_claimed；领过的、吊销的、过期的不能再领", () => {
    const s = new CoreSim();
    const id = createToken(s, "operate", { name: "终端里的 Claude" });
    const r = claim(s, id, HASH(7));
    expect(r.ok).toBe(true);
    expect(r.ok && r.result).toEqual({ tokenId: id, name: "终端里的 Claude", scope: "operate", expiresAt: null });
    expect(s.get("apiTokens", id)).toMatchObject({ status: "active", tokenHash: HASH(7), claimedAt: s.now });
    const n = s.state.find("notifications", { kind: "api_token_claimed" });
    expect(n).toHaveLength(1);
    expect(n[0]!.title).toBe("令牌「终端里的 Claude」已被领取");
    // 领过的再领（换一个编号也一样）：被拒
    expect(claim(s, id)).toMatchObject({ ok: false, code: "invalid_state" });
    const rev = createToken(s, "read");
    s.run("user", { type: "api_token.revoke", payload: { tokenId: rev } });
    expect(claim(s, rev)).toMatchObject({ ok: false, code: "invalid_state" });
    const exp = createToken(s, "read", { expiresAt: "2026-01-01T01:00:00Z" });
    s.advance(2 * 3600_000);
    expect(claim(s, exp)).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("领取只能以 actor=client、用这个令牌的领取编号提交：网页、别的编号都不行", () => {
    const s = new CoreSim();
    const id = createToken(s, "read");
    const other = createToken(s, "read");
    expect(s.try("user", { type: "api_token.claim", payload: { tokenId: id, tokenHash: HASH(1) } })).toMatchObject({ ok: false, code: "forbidden" });
    // 编号里是别的令牌
    expect(s.try("client", { type: "api_token.claim", payload: { tokenId: id, tokenHash: HASH(1) } }, ids.apiTokenClaim(other))).toMatchObject({ ok: false, code: "forbidden" });
    // 编号是这个令牌的，但不是领取编号
    expect(s.try("client", { type: "api_token.claim", payload: { tokenId: id, tokenHash: HASH(1) } }, ids.clientApiCommand(id, "x"))).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.get("apiTokens", id).status).toBe("pending");
  });

  it("改名：名字规则同新建；吊销了的不能改；吊销不能重复、不能恢复", () => {
    const s = new CoreSim();
    const a = createToken(s, "read", { name: "a" });
    createToken(s, "read", { name: "b" });
    expect(s.try("user", { type: "api_token.update", payload: { tokenId: a, name: "b" } })).toMatchObject({ ok: false, code: "conflict" });
    s.run("user", { type: "api_token.update", payload: { tokenId: a, name: "a2" } });
    expect(s.get("apiTokens", a).name).toBe("a2");
    // 不改名也算改（同名不和自己冲突）
    expect(s.try("user", { type: "api_token.update", payload: { tokenId: a, name: "a2" } }).ok).toBe(true);
    s.run("user", { type: "api_token.revoke", payload: { tokenId: a } });
    expect(s.get("apiTokens", a)).toMatchObject({ status: "revoked", revokedAt: s.now });
    expect(s.try("user", { type: "api_token.revoke", payload: { tokenId: a } })).toMatchObject({ ok: false, code: "invalid_state" });
    expect(s.try("user", { type: "api_token.update", payload: { tokenId: a, name: "a3" } })).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("事件只是快照（api_token.updated）：同一串命令重放两遍，读模型一样；哈希只在事件里，令牌本身哪里都没有", () => {
    const run = () => {
      const s = new CoreSim();
      const id = createToken(s, "operate", { name: "n" });
      claim(s, id, HASH(5));
      s.run("user", { type: "api_token.update", payload: { tokenId: id, name: "m" } });
      s.run("user", { type: "api_token.revoke", payload: { tokenId: id } });
      return s;
    };
    const a = run();
    const b = run();
    expect(a.state.find("apiTokens", {})).toEqual(b.state.find("apiTokens", {}));
    // 重放：把事件逐条套到一个新的读模型上，结果和原来一样
    const replay = new MemoryState();
    const s = new CoreSim();
    const id = createToken(s, "read");
    const c = claim(s, id, HASH(99));
    expect(c.ok && c.events.map((e) => e.type)).toEqual(["api_token.updated", "notification.updated"]);
    replay.apply({ events: c.ok ? c.events : [], effects: [], cancelEffectIds: [], stopRequestedEffectIds: [], result: null }, "cmd:x", s.now);
    expect(replay.get("apiTokens", id)).toEqual(s.get("apiTokens", id));
  });
});

describe("外部程序的入口核对（5.6）", () => {
  it("命令编号必须是 cmd:ext:<令牌>:…，令牌必须存在、active、没过期", () => {
    const { s, dotId } = setup();
    const send = { type: "dot.message.send", payload: { dotId, text: "你好" } } as const;
    expect(s.try("client", send, "cmd:test:1")).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("client", send, ids.clientApiCommand("tok_nope", "1"))).toMatchObject({ ok: false, code: "invalid_token" });
    const pending = createToken(s, "operate");
    expect(asClient(s, pending, send)).toMatchObject({ ok: false, code: "invalid_token" });
    const exp = activeToken(s, "operate", { expiresAt: "2026-01-01T01:00:00Z" });
    expect(asClient(s, exp, send).ok).toBe(true);
    s.advance(3600_000);
    expect(asClient(s, exp, send)).toMatchObject({ ok: false, code: "invalid_token" });
    const rev = activeToken(s, "operate");
    expect(asClient(s, rev, send).ok).toBe(true);
    s.run("user", { type: "api_token.revoke", payload: { tokenId: rev } });
    // 吊销之后提交的命令一律被拒
    expect(asClient(s, rev, send)).toMatchObject({ ok: false, code: "invalid_token" });
  });

  it("档位表（CLIENT_COMMAND_SCOPE）：每条命令按最低档位核对，表里没有的哪一档都不行", () => {
    const s = new CoreSim();
    const tok = { read: activeToken(s, "read"), operate: activeToken(s, "operate"), admin: activeToken(s, "admin") };
    const allTypes = CommandBody.options.map((o) => o.shape.type.value) as CommandType[];
    // 直接调入口：载荷只放路由固定的字段（和 dot.create 要的几项），过了入口的命令在这里就算过（处理函数另测）。
    const verdict = (type: CommandType, scope: ApiTokenScope): string => {
      const fixed = COMMAND_ROUTES.find((r) => r.command === type && r.fixed)?.fixed ?? {};
      const payload = { ...fixed, ...(type === "dot.create" ? { proposalRequestId: null, model: null, permissionCeiling: "read_only" } : {}) };
      const cmd = { commandId: ids.clientApiCommand(tok[scope], `v${++cmdNo}`), actor: "client", issuedAt: s.now, body: { type, payload } } as unknown as Command;
      try {
        checkClientCommand(new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) }), cmd);
        return "pass";
      } catch (e) {
        if (e instanceof CommandRejected) return e.code === "forbidden" ? "forbidden" : "pass";
        throw e;
      }
    };
    for (const type of allTypes) {
      if (type === "api_token.claim") continue;
      const need = CLIENT_COMMAND_SCOPE[type];
      for (const scope of ["read", "operate", "admin"] as const) {
        const want = need && API_TOKEN_SCOPE_RANK[scope] >= API_TOKEN_SCOPE_RANK[need] ? "pass" : "forbidden";
        expect(verdict(type, scope), `${type} ${scope}`).toBe(want);
      }
    }
    // 只能网页的几条（5.2）：审批、不跑检查直接合并、清除泄露、条目、Windows 沙箱、令牌管理
    for (const t of ["branch.merge.skip_checks", "secret.purge_leak", "runtime.create", "runtime.install", "codex.windows_sandbox.setup", "api_token.create", "api_token.revoke", "vault.rekey"] as CommandType[]) {
      expect(CLIENT_COMMAND_SCOPE[t], t).toBeUndefined();
    }
  });

  it("路由固定的字段（by: user、from: user、手动压缩）外部程序改不了", () => {
    const { s, dotId } = setup();
    const op = activeToken(s, "operate");
    expect(asClient(s, op, { type: "request.respond", payload: { requestId: "req_x", by: "dot", text: "x" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(asClient(s, op, { type: "work_order.cancel", payload: { workOrderId: "wo_x", by: "dot", reason: "x" } } as CommandBodyInput)).toMatchObject({ ok: false, code: "forbidden" });
    expect(asClient(s, op, { type: "agent.message.send", payload: { agentId: "agt_x", from: "dot", text: "x" } } as CommandBodyInput)).toMatchObject({ ok: false, code: "forbidden" });
    expect(asClient(s, op, { type: "dot.compact", payload: { dotId, trigger: "threshold", resume: true, tokensEstimate: null, contextWindow: null } } as CommandBodyInput)).toMatchObject({ ok: false, code: "forbidden" });
    expect(asClient(s, op, { type: "dot.pause", payload: { dotId, reason: "daily_cost" } } as CommandBodyInput)).toMatchObject({ ok: false, code: "forbidden" });
    expect(asClient(s, op, { type: "dot.pause", payload: { dotId, reason: "user" } } as CommandBodyInput).ok).toBe(true);
  });
});
