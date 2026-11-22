// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 骨架的契约（m5-spec 第 13 节）：新实体和老数据的默认值、编号拼法、路由的令牌档位、外部程序不能改的设置、
// 绝对路径字段的标记（13.4 的完整性测试）、工具集第 5 版。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as C from "../src/index.ts";
import {
  ABS_PATH_KEEP,
  ABS_PATH_REWRITE,
  AGENT_MCP_SERVER_NAME,
  Agent,
  AgentTurn,
  ApiToken,
  CLIENT_COMMAND_SCOPE,
  CLIENT_FORBIDDEN_SETTING_PATHS,
  COMMAND_ROUTES,
  CommandBody,
  DEFAULT_SETTINGS,
  DOT_MCP_SERVER_NAME,
  Dot,
  DotCompaction,
  DotSession,
  DotTurn,
  ID_PREFIX,
  NOT_ABS_PATH,
  ScheduledTask,
  Settings,
  SpecialistDotTools,
  ChiefDotTools,
  TOOLSET_VERSION,
  WorkOrder,
  clientCommandTokenId,
  dotMcpToolName,
  dotToolCommandSessionId,
  eventStream,
  ids,
  isAbsPathSchema,
  isClientForbiddenSettingPath,
} from "../src/index.ts";

describe("老数据的默认值（m5-spec 13.4）", () => {
  it("Dot 补 API 大脑、按全局的上限；外部大脑时 model 可以为 null", () => {
    const base = {
      id: "dot_x",
      name: "n",
      charter: "",
      model: { provider: "faux", modelId: "m" },
      projectIds: [],
      permissionCeiling: "workspace_write",
      orchestrationGuide: null,
      status: "idle",
      pauseReason: null,
      errorMessage: null,
      currentSessionId: null,
      rotating: false,
      usageWarned: false,
      createdAt: "t",
      updatedAt: "t",
    };
    const d = Dot.parse(base);
    expect(d.brain).toEqual({ kind: "api" });
    expect(d.budget).toEqual({ daily: { kind: "inherit" }, monthly: { kind: "inherit" } });
    expect(d.pausedPeriod).toBeNull();
    expect(d.capOverride).toEqual({});
    const ext = Dot.parse({ ...base, model: null, brain: { kind: "codex", runtimeId: "rt:codex" } });
    expect(ext.brain).toEqual({ kind: "codex", runtimeId: "rt:codex", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false });
    expect(() => C.apiModelOf(ext)).toThrow();
    expect(Dot.safeParse({ ...base, brain: { kind: "acp", runtimeId: "rt:x" } }).success).toBe(false);
    expect(Dot.safeParse({ ...base, budget: { daily: { kind: "usd", usd: 0 } } }).success).toBe(false);
  });

  it("DotSession 的大脑字段、brainGeneration 补 0；DotTurn、DotCompaction、WorkOrder、Agent、AgentTurn 的新字段", () => {
    const s = DotSession.parse({
      id: "dss_x",
      dotId: "dot_x",
      status: "active",
      nonce: "n",
      systemPrompt: "",
      tools: [],
      startedAt: "t",
      endedAt: null,
      lastContextTokens: null,
    });
    expect(s).toMatchObject({ brain: { kind: "api" }, nativeThreadId: null, nativeThreadPending: false, usage: null, reseedPending: null, brainGeneration: 0 });
    expect(Object.keys(C.newSessionBrainFields()).every((k) => k in s)).toBe(true);
    expect(DotTurn.shape.costSource.parse(undefined)).toBeNull();
    expect(DotCompaction.shape.by.parse(undefined)).toBe("opendots");
    expect(WorkOrder.shape.budget.parse(undefined)).toEqual({ costUsd: null, warned: false, reached: false });
    expect(Agent.shape.reportServerName.parse(undefined)).toBe("opendots");
    expect(Agent.shape.createdViaTokenId.parse(undefined)).toBeNull();
    expect(Agent.shape.queuedReason.parse("cost_cap")).toBe("cost_cap");
    expect(AgentTurn.shape.spend.parse(undefined)).toBeNull();
    expect(AgentTurn.shape.dotId.parse(undefined)).toBeNull();
  });

  it("新设置组都有默认值", () => {
    expect(DEFAULT_SETTINGS.dotBrain).toMatchObject({ idleStopMin: 30, codexAutoCompactFraction: 0.9, claudeCacheTtl: "1h", reseedMaxChars: 10_000 });
    expect(DEFAULT_SETTINGS.budget).toEqual({
      dotMonthlyUsd: null,
      totalDailyUsd: null,
      totalMonthlyUsd: null,
      warnPercent: 80,
      autoResume: true,
      interruptMetered: true,
    });
    expect(DEFAULT_SETTINGS.schedules).toEqual({ minIntervalMin: 60, maxPerDot: 10 });
    expect(DEFAULT_SETTINGS.notify).toMatchObject({ pendingRequests: true, budget: true, scheduleFired: false, agentTurnEnded: false });
    expect(Settings.safeParse({ schedules: { minIntervalMin: 10 } }).success).toBe(false);
  });
});

describe("新实体（m5-spec 5.1、7.1）", () => {
  it("ApiToken 的名字 1～60 字", () => {
    const t = { id: "tok_x", name: "脚本", scope: "operate", status: "pending", expiresAt: null, createdAt: "t", claimedAt: null, revokedAt: null, tokenHash: null };
    expect(ApiToken.parse(t).scope).toBe("operate");
    expect(ApiToken.safeParse({ ...t, name: "" }).success).toBe(false);
    expect(ApiToken.safeParse({ ...t, name: "字".repeat(61) }).success).toBe(false);
  });

  it("定时任务的三种时间", () => {
    const base = {
      id: "sch_x",
      dotId: "dot_x",
      title: "早报",
      instruction: "看一下昨晚的 CI",
      author: "dot",
      viaTokenId: null,
      timezone: "Asia/Shanghai",
      status: "active",
      nextRunAt: null,
      seq: 0,
      lastFiredAt: null,
      lastDeliveryId: null,
      firedCount: 0,
      missedCount: 0,
      createdBy: "dot",
      requestId: null,
      endsAt: null,
      createdAt: "t",
      updatedAt: "t",
    };
    expect(ScheduledTask.parse({ ...base, schedule: { kind: "once", at: "2026-11-20T09:00" } }).catchUp).toBe("once");
    expect(ScheduledTask.safeParse({ ...base, schedule: { kind: "once", at: "2026-11-20 09:00" } }).success).toBe(false);
    expect(ScheduledTask.safeParse({ ...base, schedule: { kind: "daily", times: ["09:00", "24:00"] } }).success).toBe(false);
    expect(ScheduledTask.safeParse({ ...base, schedule: { kind: "daily", times: ["09:00"], weekdays: [1, 5] } }).success).toBe(true);
    expect(ScheduledTask.safeParse({ ...base, schedule: { kind: "interval", everyMinutes: 60, anchor: "2026-11-19T00:00:00.000Z" } }).success).toBe(true);
  });

  it("新事件的流", () => {
    const tok = ApiToken.parse({ id: "tok_x", name: "n", scope: "read", status: "pending", expiresAt: null, createdAt: "t", claimedAt: null, revokedAt: null, tokenHash: null });
    expect(eventStream({ type: "api_token.updated", payload: tok })).toEqual({ kind: "system", id: "tok_x" });
    expect(eventStream({ type: "vault.unlocked", payload: { failedAttempts: 0 } })).toEqual({ kind: "system", id: "vault" });
    expect(eventStream({ type: "data_dir.moved", payload: { moveId: "mov_x", from: "/a", to: "/b" } })).toEqual({ kind: "system", id: "data_dir" });
  });
});

describe("编号（m5-spec 13.1、13.3）", () => {
  it("新前缀和拼法", () => {
    expect(ID_PREFIX).toMatchObject({ apiToken: "tok", scheduledTask: "sch", move: "mov" });
    const mcp = ids.dotMcpCommand("dss_1", 3, 2, "0123456789abcdef");
    expect(mcp).toBe("cmd:dot:dss_1:mcp:3:2:0123456789abcdef");
    // 前缀仍是 cmd:dot:<会话>:，actor=dot 的核对不用改
    expect(dotToolCommandSessionId(mcp)).toBe("dss_1");
    expect(clientCommandTokenId(ids.clientApiCommand("tok_1", "abc"))).toBe("tok_1");
    expect(clientCommandTokenId(ids.clientMcpCommand("tok_1", "r1"))).toBe("tok_1");
    expect(ids.apiTokenClaim("tok_1")).toBe("cmd:ext:tok_1:claim");
    expect(clientCommandTokenId("cmd:dot:dss_1:1:0")).toBeNull();
    expect(ids.spendRecord("agt_1", 4)).toBe("cmd:spend:agt_1:4");
    expect(ids.budgetNotification("total", "monthly", "2026-11", "warn")).toBe("ntf:budget:total:monthly:2026-11:warn");
  });

  it("服务名常量和 Dot 工具全名", () => {
    expect(AGENT_MCP_SERVER_NAME).toBe("opendots_agent");
    expect(DOT_MCP_SERVER_NAME).toBe("opendots_dot");
    expect(dotMcpToolName("agent_list")).toBe("mcp__opendots_dot__agent_list");
  });
});

describe("命令（m5-spec 13.1）", () => {
  it("dot.pause 的新原因带周期；dot.resume 带 overCap", () => {
    const p = CommandBody.parse({ type: "dot.pause", payload: { dotId: "dot_x", reason: "monthly_cost", period: "2026-11" } });
    expect(p.payload).toMatchObject({ reason: "monthly_cost", period: "2026-11" });
    expect(CommandBody.safeParse({ type: "dot.resume", payload: { dotId: "dot_x", overCap: "weekly" } }).success).toBe(false);
  });

  it("schedule.create：直接建，或者带 fromRequestId 批准", () => {
    const direct = CommandBody.parse({
      type: "schedule.create",
      payload: { dotId: "dot_x", title: "t", instruction: "i", schedule: { kind: "daily", times: ["09:00"] } },
    });
    expect(direct.payload).toMatchObject({ dotId: "dot_x", catchUp: "once" });
    const approve = CommandBody.parse({ type: "schedule.create", payload: { fromRequestId: "req_x", edits: { title: "改过" } } });
    expect(approve.payload).toMatchObject({ fromRequestId: "req_x", edits: { title: "改过" } });
  });

  it("watchdog.fire 的新规则", () => {
    for (const rule of ["schedule_due", "budget_period", "api_token_expiring"]) {
      expect(CommandBody.safeParse({ type: "watchdog.fire", payload: { rule, objectId: "platform", version: 1 } }).success, rule).toBe(true);
    }
  });
});

describe("令牌档位（m5-spec 5.2、5.4、5.6）", () => {
  it("每条命令路由都写了 tokenScope", () => {
    for (const r of COMMAND_ROUTES) expect(["operate", "admin", "web"], `${r.method} ${r.path}`).toContain(r.tokenScope);
  });

  it("令牌能走的路由，决策函数的档位表里都有，档位一致；只能网页的路由，命令不在表里", () => {
    for (const r of COMMAND_ROUTES) {
      const scope = CLIENT_COMMAND_SCOPE[r.command];
      if (r.tokenScope === "web") expect(scope, r.command).toBeUndefined();
      else expect(scope, r.command).toBe(r.tokenScope);
    }
  });

  it("审批、令牌管理、条目、密钥库、搬家、清除泄露不在表里", () => {
    for (const c of [
      "api_token.create",
      "api_token.update",
      "api_token.revoke",
      "runtime.create",
      "runtime.update",
      "runtime.install",
      "codex.windows_sandbox.setup",
      "secret.purge_leak",
      "branch.merge.skip_checks",
      "vault.rekey",
      "data_dir.record",
    ] as const) {
      expect(CLIENT_COMMAND_SCOPE[c], c).toBeUndefined();
    }
  });

  it("外部程序不能改的设置", () => {
    expect(CLIENT_FORBIDDEN_SETTING_PATHS).toContain("providers");
    for (const p of ["codex", "codex.binary", "codex.codexHome", "providers", "info.model", "info.mcpServers", "info.allowedDirs", "info.webRequiresApproval", "info.searchSources"]) {
      expect(isClientForbiddenSettingPath(p), p).toBe(true);
    }
    for (const p of ["info.maxConcurrent", "budget.totalDailyUsd", "runaway.dailyCostUsd", "codexfoo", "providersX"]) {
      expect(isClientForbiddenSettingPath(p), p).toBe(false);
    }
  });
});

describe("工具集第 5 版（m5-spec 7.3、6.7）", () => {
  it("两种 Dot 都有 schedule_request；任务单加 budgetUsd", () => {
    expect(TOOLSET_VERSION).toBe(6);
    expect(SpecialistDotTools.schedule_request).toBe(ChiefDotTools.schedule_request);
    const p = SpecialistDotTools.schedule_request.parameters;
    expect(p.safeParse({ action: "create", title: "t", instruction: "i", schedule: { kind: "once", at: "2026-11-20T09:00" }, reason: "r" }).success).toBe(true);
    expect(p.safeParse({ action: "cancel", scheduleId: "sch_x", reason: "r" }).success).toBe(true);
    expect(SpecialistDotTools.work_order_open.parameters.safeParse({ title: "t", budgetUsd: 3 }).success).toBe(true);
    expect(ChiefDotTools.work_order_create.parameters.shape.budgetUsd).toBeDefined();
  });
});

// ---------- 绝对路径字段（m5-spec 13.4"怎么保证没漏"） ----------

/** 名字像路径的字段（旧办法，只当提醒）。 */
const PATH_LIKE = /(?:path|paths|dir|dirs|file|files|home|root|roots|executable|binary|cwd)$/i;

interface Found {
  marked: Set<string>;
  pathLike: Set<string>;
}

function isStringish(s: z.ZodType): boolean {
  const def = (s as unknown as { def: { type: string; innerType?: z.ZodType; element?: z.ZodType; valueType?: z.ZodType } }).def;
  switch (def.type) {
    case "string":
      return true;
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "catch":
    case "readonly":
      return isStringish(def.innerType!);
    case "array":
      return isStringish(def.element!);
    case "record":
      return isStringish(def.valueType!);
    default:
      return false;
  }
}

/** 字段的写法：数组元素加 []、记录的值加 {}（和名单的写法一样）。 */
function leafPath(s: z.ZodType, path: string): string {
  const def = (s as unknown as { def: { type: string; innerType?: z.ZodType; element?: z.ZodType; valueType?: z.ZodType } }).def;
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "catch":
    case "readonly":
      return leafPath(def.innerType!, path);
    case "array":
      return leafPath(def.element!, `${path}[]`);
    case "record":
      return leafPath(def.valueType!, `${path}{}`);
    default:
      return path;
  }
}

function walk(s: z.ZodType, path: string, out: Found): void {
  if (isAbsPathSchema(s)) out.marked.add(path);
  const def = (s as unknown as { def: Record<string, unknown> & { type: string } }).def;
  switch (def.type) {
    case "object": {
      for (const [k, v] of Object.entries((s as z.ZodObject).shape)) {
        const p = `${path}.${k}`;
        if (PATH_LIKE.test(k) && isStringish(v as z.ZodType)) out.pathLike.add(leafPath(v as z.ZodType, p));
        walk(v as z.ZodType, p, out);
      }
      return;
    }
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "catch":
    case "readonly":
    case "nonoptional":
      return walk(def.innerType as z.ZodType, path, out);
    case "array":
      return walk(def.element as z.ZodType, `${path}[]`, out);
    case "record":
      return walk(def.valueType as z.ZodType, `${path}{}`, out);
    case "union":
      for (const o of def.options as z.ZodType[]) walk(o, path, out);
      return;
    case "intersection":
      walk(def.left as z.ZodType, path, out);
      walk(def.right as z.ZodType, path, out);
      return;
    case "pipe":
      return walk(def.in as z.ZodType, path, out);
    default:
      return;
  }
}

/** 所有实体（事件里带的快照）和设置。事件载荷是某个导出的实体结构时按实体名记；内联的载荷（事件本身不改）不看。 */
function roots(): [string, z.ZodType][] {
  const names = new Map<unknown, string>();
  for (const [k, v] of Object.entries(C)) if (v instanceof z.ZodType) names.set(v, k);
  const out = new Map<string, z.ZodType>();
  for (const option of (C.EventBody as unknown as { options: z.ZodObject[] }).options) {
    const payload = option.shape.payload as z.ZodType;
    const name = names.get(payload);
    if (name) out.set(name, payload);
  }
  return [...out.entries()];
}

describe("绝对路径字段的标记（m5-spec 13.4）", () => {
  const found: Found = { marked: new Set(), pathLike: new Set() };
  const rs = roots();
  for (const [name, schema] of rs) walk(schema, name, found);

  it("事件里的实体都看到了", () => {
    const names = rs.map(([n]) => n);
    for (const n of ["Workspace", "Agent", "AgentTurn", "Item", "CheckRun", "Merge", "InfoTask", "AgentRuntime", "Project", "Settings", "DataDirState", "ScheduledTask", "ApiToken"]) {
      expect(names, n).toContain(n);
    }
  });

  it("打了标记的字段都在\"要改\"或\"不改\"的名单里，名单里的都打了标记", () => {
    const listed = new Set([...ABS_PATH_REWRITE, ...ABS_PATH_KEEP]);
    expect([...found.marked].filter((p) => !listed.has(p)).sort(), "打了标记、不在名单里").toEqual([]);
    expect([...listed].filter((p) => !found.marked.has(p)).sort(), "在名单里、没打标记").toEqual([]);
    expect(ABS_PATH_REWRITE.filter((p) => ABS_PATH_KEEP.includes(p))).toEqual([]);
  });

  it("名字像路径的字段要么打了标记，要么写明不是绝对路径", () => {
    const allowed = new Set([...found.marked, ...NOT_ABS_PATH]);
    expect([...found.pathLike].filter((p) => !allowed.has(p)).sort()).toEqual([]);
    expect(NOT_ABS_PATH.filter((p) => !found.pathLike.has(p)).sort(), "NOT_ABS_PATH 里过时的项").toEqual([]);
  });
});
