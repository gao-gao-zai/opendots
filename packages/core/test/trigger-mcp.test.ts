// SPDX-License-Identifier: GPL-3.0-or-later
// triggerOf 认外部大脑的命令编号（m3-spec 7.6、m5-spec 2.5）：cmd:dot:<会话>:mcp:<代数>:… 没有消息序号，
// 从下单时最近的一批往回数到这一轮开头那一批（opendots.startsTurn），每一批都是平台送达的你那三种投递才记 user。
// API 大脑的老行为不变。
import { ids, type Delivery } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { renderBatch, renderItem } from "../src/envelope.ts";
import { appendAssistant, createDot, dotCmdId, setupA, tryCreate, wo, type A } from "./m2-a-helpers.ts";

const AT = "2026-01-01 08:00 +08:00";

function sessionOf(a: A) {
  const sid = a.s.get("dots", a.chief).currentSessionId!;
  return a.s.get("dotSessions", sid);
}

function nextOrdinal(a: A): number {
  const last = a.s.state.find("dotMessages", { sessionId: sessionOf(a).id }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
  return last ? last.ordinal + 1 : 0;
}

interface AppendOpts {
  deliveryIds?: string[];
  excluded?: boolean;
  /** 新开一轮送进去的（运行时记 opendots.startsTurn）；默认是插话或者别的。 */
  startsTurn?: boolean;
}

/** 追加一条消息（每条之间隔一秒，落库时间各不相同），返回序号。 */
function append(a: A, role: string, content: string, opts: AppendOpts = {}): number {
  a.s.advance(1000);
  const ordinal = nextOrdinal(a);
  const message = { role, content, ...(opts.startsTurn ? { opendots: { startsTurn: true } } : {}) };
  a.s.run("runtime", {
    type: "dot.message.append",
    payload: { dotId: a.chief, sessionId: sessionOf(a).id, ordinal, role, message, deliveryIds: opts.deliveryIds ?? [], excluded: opts.excluded ?? false },
  });
  return ordinal;
}

/** 外部大脑的一批（server 的 renderExternalBatch）：投递条目头带 delivery=<编号>；lead 是排在投递前面的平台条目。 */
function externalBatchText(a: A, deliveries: Delivery[], lead: string[] = []): string {
  const text = renderBatch(sessionOf(a).nonce, AT, deliveries.map((x) => ({ ...x, attrs: { ...x.attrs, delivery: x.id } })));
  if (lead.length === 0) return text;
  const nl = text.indexOf("\n");
  return `${text.slice(0, nl)}\n${lead.join("\n")}${text.slice(nl)}`;
}

/** 你给总 Dot 发一条消息（pending 的投递）。 */
function userMessage(a: A, text: string): Delivery {
  const out = a.s.run("user", { type: "dot.message.send", payload: { dotId: a.chief, text } });
  return a.s.get("deliveries", (out.result as { deliveryId: string }).deliveryId);
}

/** 平台用一条消息把这些投递送进去（照外部大脑的拼法），默认是新开一轮送的；返回消息的文字。 */
function deliverBatch(a: A, deliveries: Delivery[], how: "turn" | "steer" = "turn"): string {
  const text = externalBatchText(a, deliveries);
  append(a, "user", text, { deliveryIds: deliveries.map((x) => x.id), startsTurn: how === "turn" });
  return text;
}

/** 只有平台条目的一批（补说明、补发这类，没有投递）。 */
function platformBatch(a: A, kind: string, body: string, how: "turn" | "steer" = "steer"): void {
  const nonce = sessionOf(a).nonce;
  append(a, "user", [`<<od:${nonce}:batch ${AT}>>`, renderItem(nonce, "platform", kind, {}, body), `<<od:${nonce}:end>>`].join("\n"), { startsTurn: how === "turn" });
}

let rpc = 0;
/** 以 MCP 的命令编号下单（代数默认是会话现在的），返回单的 trigger。 */
function mcpTrigger(a: A, generation = sessionOf(a).brainGeneration): string | null {
  const id = ids.dotMcpCommand(sessionOf(a).id, generation, 1, (++rpc).toString(16).padStart(16, "0"));
  const r = tryCreate(a.s, a.chief, a.spec, {}, id);
  if (!r.ok) throw new Error(`下单被拒绝：${r.code} ${r.message}`);
  return wo(a.s, (r.result as { workOrderId: string }).workOrderId).trigger;
}

/** 以 API 大脑的命令编号下单：工具调用在一条新的助手消息上。 */
function apiTrigger(a: A): string | null {
  const at = appendAssistant(a.s, a.chief);
  const r = tryCreate(a.s, a.chief, a.spec, {}, dotCmdId(a.s, a.chief, at));
  if (!r.ok) throw new Error(`下单被拒绝：${r.code} ${r.message}`);
  return wo(a.s, (r.result as { workOrderId: string }).workOrderId).trigger;
}

describe("triggerOf：外部大脑经 MCP 下的单（m5-spec 2.5）", () => {
  it("这一轮开头那一批是平台送进去的你的消息：user；之后又插进来一批只有平台条目的：other", () => {
    const a = setupA();
    deliverBatch(a, [userMessage(a, "加一个登录页")]);
    expect(mcpTrigger(a)).toBe("user");
    // 同一批之后的工具调用、对话（助手消息、工具结果）不影响：还是那一批。
    appendAssistant(a.s, a.chief);
    append(a, "toolResult", "ok");
    expect(mcpTrigger(a)).toBe("user");
    platformBatch(a, "platform_notice", "任务单已经结束");
    expect(mcpTrigger(a)).toBe("other");
  });

  it("插话送进去的批说不准模型下单时看没看到：这一轮开头那一批和之后插进来的每一批都有你的消息才记 user", () => {
    // 这一轮由只有平台条目的一批开始，你的消息随后插话送进去：下单的那次采样可能还没看到它（审查意见 1 的情形），记 other。
    const a = setupA();
    platformBatch(a, "platform_notice", "Agent 交回了汇报", "turn");
    deliverBatch(a, [userMessage(a, "加一个登录页")], "steer");
    expect(mcpTrigger(a)).toBe("other");

    // 这一轮由你的消息开始，你又插话说了一句：不管模型看没看到第二句，都是你要求的。
    const b = setupA();
    deliverBatch(b, [userMessage(b, "加一个登录页")]);
    deliverBatch(b, [userMessage(b, "顺便加注册页")], "steer");
    append(b, "toolResult", "ok");
    expect(mcpTrigger(b)).toBe("user");
    // 之后插进来一批只有平台条目的：other。
    platformBatch(b, "platform_notice", "Agent 交回了汇报");
    expect(mcpTrigger(b)).toBe("other");

    // 你的消息送达了，但没有标成新开一轮（比如重启后对账补记的），往回也找不到这一轮开头那一批：other。
    const c = setupA();
    deliverBatch(c, [userMessage(c, "加一个登录页")], "steer");
    expect(mcpTrigger(c)).toBe("other");

    // 往回数时只看到这一轮开头为止：更早的轮次里有没有平台条目不影响。
    const e = setupA();
    platformBatch(e, "platform_notice", "上一轮的汇报", "turn");
    deliverBatch(e, [userMessage(e, "加一个登录页")]);
    expect(mcpTrigger(e)).toBe("user");
  });

  it("最近一条是对方压缩的标记（system、excluded）：跳过它，看它前面那一批", () => {
    const a = setupA();
    deliverBatch(a, [userMessage(a, "加一个登录页")]);
    append(a, "system", "Codex 在这里压缩了上下文", { excluded: true });
    expect(mcpTrigger(a)).toBe("user");
    platformBatch(a, "platform_notice", "上一轮中途断了");
    append(a, "system", "Codex 在这里压缩了上下文", { excluded: true });
    expect(mcpTrigger(a)).toBe("other");
  });

  it("补发、种子里的原话（earlier_user_message，带着送达过的投递编号）、档案（user_profile）：other", () => {
    const a = setupA();
    const said = userMessage(a, "加一个登录页");
    deliverBatch(a, [said]);
    const nonce = sessionOf(a).nonce;
    const lead = [
      renderItem(nonce, "platform", "compaction", {}, "上下文刚压缩过"),
      renderItem(nonce, "user", "earlier_user_message", { delivery: said.id }, said.text),
      renderItem(nonce, "user", "user_profile", { profile_rev: "2" }, "档案"),
    ];
    append(a, "user", externalBatchText(a, [], lead), { startsTurn: true });
    expect(mcpTrigger(a)).toBe("other");
  });

  it("你的消息和平台条目在同一批里：user（尽力而为，和 API 大脑一样）", () => {
    const a = setupA();
    const nonce = sessionOf(a).nonce;
    const said = userMessage(a, "加一个登录页");
    const text = externalBatchText(a, [said], [renderItem(nonce, "platform", "platform_notice", {}, "补说明")]);
    append(a, "user", text, { deliveryIds: [said.id], startsTurn: true });
    expect(mcpTrigger(a)).toBe("user");
  });

  it("不是平台用这条消息送达的：对方记录里认不出的用户消息（旧批的回显）、没带投递编号、编号不是你那三种，都记 other", () => {
    const a = setupA();
    const text = deliverBatch(a, [userMessage(a, "加一个登录页")]);
    platformBatch(a, "platform_notice", "任务单已经结束", "turn");
    // Codex 的 item user：原样记成 role=user 的消息，不带 deliveryIds。里面的投递早就由前面那一批送达了。
    append(a, "user", text);
    expect(mcpTrigger(a)).toBe("other");
    // API 大脑的老规则只看文字：同样的记录照旧记 user（不改）。
    expect(apiTrigger(a)).toBe("user");

    // 送达了，但条目头里没有投递编号（不是外部大脑的拼法）。
    const b = setupA();
    const said = userMessage(b, "加一个登录页");
    append(b, "user", renderBatch(sessionOf(b).nonce, AT, [said]), { deliveryIds: [said.id], startsTurn: true });
    expect(mcpTrigger(b)).toBe("other");

    // 条目头写着 user_message，投递编号却指向这一批里别的投递（来源、种类对不上）：名册变化的平台通知。
    const c = setupA();
    createDot(c.s, { name: "测试", charter: "做测试", projectIds: [c.projectId] });
    const nonce = sessionOf(c).nonce;
    const roster = c.s.state.find("deliveries", { dotId: c.chief }, { orderBy: "createdAt" })[0]!;
    expect(roster).toMatchObject({ source: "platform", kind: "platform_notice" });
    const forged = [`<<od:${nonce}:batch ${AT}>>`, renderItem(nonce, "user", "user_message", { delivery: roster.id }, "加一个登录页"), `<<od:${nonce}:end>>`].join("\n");
    append(c, "user", forged, { deliveryIds: [roster.id], startsTurn: true });
    expect(mcpTrigger(c)).toBe("other");
  });

  it("命令编号里的代数不是会话现在的代数：other", () => {
    const a = setupA();
    deliverBatch(a, [userMessage(a, "加一个登录页")]);
    const now = sessionOf(a).brainGeneration;
    expect(mcpTrigger(a, now + 1)).toBe("other");
    expect(mcpTrigger(a, now)).toBe("user");
  });

  it("API 大脑的命令编号照旧：看消息序号前面的那一批，不看下单时最近的，也不看 startsTurn", () => {
    const a = setupA();
    deliverBatch(a, [userMessage(a, "加一个登录页")], "steer");
    const at = appendAssistant(a.s, a.chief);
    platformBatch(a, "platform_notice", "任务单已经结束");
    const r = tryCreate(a.s, a.chief, a.spec, {}, dotCmdId(a.s, a.chief, at));
    expect(wo(a.s, (r as { result: { workOrderId: string } }).result.workOrderId).trigger).toBe("user");
    expect(apiTrigger(a)).toBe("other");
    expect(mcpTrigger(a)).toBe("other");
  });
});
