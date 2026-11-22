// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { dotToolJsonSchemasV6 } from "@opendots/contracts";
import { normalizeSkillPackage } from "@opendots/core";
import { DEFAULT_DOT_BEHAVIOR } from "./prompt.ts";
import { createDotEnv } from "./testing/faux.ts";
import { setup as externalEnv } from "./external/review-a-env.ts";
import { CLAUDE_LIKE, CODEX_LIKE, FakeBrainDriver } from "./testing/fake-brain.ts";

const text = (message: unknown) => JSON.stringify(message);

describe("旧会话默认规则持久补发", () => {
  test("API不为规则单独唤醒；正常投递确认一次，重启不重复且工具表冻结", async () => {
    const env = await createDotEnv();
    try {
      const id = env.sessionId();
      const frozenTools = dotToolJsonSchemasV6("specialist");
      env.host.mutate((draft) => draft.update("dotSessions", id, { replyStyleVersion: 0, systemPrompt: "旧冻结系统提示词", toolsetVersion: 6, tools: frozenTools }));
      await env.manager.stop();
      await env.restart();
      await env.idle();
      expect(env.faux.state.callCount).toBe(0);
      expect(env.host.messages(id)).toEqual([]);
      env.faux.setResponses([fauxAssistantMessage("完成"), fauxAssistantMessage("继续"), fauxAssistantMessage("再次完成")]);
      env.send("正常任务");
      await env.idle();
      expect(env.host.state.get("dotSessions", id)).toMatchObject({ replyStyleVersion: 1, systemPrompt: "旧冻结系统提示词", tools: frozenTools, toolsetVersion: 6 });
      const userMessages = () => env.host.messages(id).filter((row) => row.role === "user");
      expect(text(userMessages()[0]!.message)).toContain(DEFAULT_DOT_BEHAVIOR.slice(0, 25));
      env.send("继续任务");
      await env.idle();
      await env.manager.stop();
      await env.restart();
      env.send("重启后的任务");
      await env.idle();
      expect(userMessages().filter((row) => text(row.message).includes("平台当前默认回复与协调规则"))).toHaveLength(1);
      const upgrades = env.host.commandsOf("dot.message.append").filter((entry) => entry.cmd.body.payload.replyStyleVersion === 1);
      expect(upgrades).toHaveLength(1);
      expect(upgrades[0]!.cmd.body.payload.deliveryIds).toHaveLength(1);
      expect(env.effectErrors).toEqual([]);
    } finally { await env.manager.stop(); }
  });

  for (const [label, capabilities] of [["Codex输入确认", CODEX_LIKE], ["Claude钩子协议", CLAUDE_LIKE]] as const) {
    test(`${label}：只在送达确认时保存规则版本，冷恢复不重复`, async () => {
      const env = await externalEnv({ driver: new FakeBrainDriver("codex", capabilities) });
      try {
        // 模拟从旧数据库读取的冻结会话；不使用真实进程或用户配置。
        Object.assign(env.host.state.get("dotSessions", env.session().id)!, { replyStyleVersion: 0, systemPrompt: "旧冻结系统提示词", toolsetVersion: 6, tools: dotToolJsonSchemasV6("chief") });
        await env.restart();
        await env.rt.reconcile();
        await env.settle();
        expect(env.driver.opens).toHaveLength(0);
        const deliveryId = env.send("正常任务");
        await env.settle();
        const first = env.driver.session;
        expect(first.last().text).toContain("reply_style_version=1");
        expect(env.session().replyStyleVersion).toBe(0);
        first.emit({ type: "turn.started" }); first.confirm();
        await env.settle();
        expect(env.session().replyStyleVersion).toBe(1);
        expect(env.delivery(deliveryId).status).toBe("delivered");
        first.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null });
        await env.settle();
        await env.restart();
        env.send("继续任务");
        await env.settle();
        expect(env.driver.session.last().text).not.toContain("reply_style_version=1");
        expect(env.session()).toMatchObject({ toolsetVersion: 6, systemPrompt: "旧冻结系统提示词", tools: dotToolJsonSchemasV6("chief") });
        expect(env.host.internalErrors).toEqual([]);
      } finally { await env.rt.stop(); }
    });
  }
});

test("外部原生压缩补发使用完整旧快照，目录升级不会替换资源", async () => {
  const env = await externalEnv({ driver: new FakeBrainDriver("codex", CLAUDE_LIKE) });
  try {
    const now = env.host.clock.now();
    const old = normalizeSkillPackage({ skillId: "pinned", version: "1.0", title: "固定方法", description: "旧方法", body: "旧正文", resources: { "ref.md": "旧资源" }, roles: ["chief"], targetKinds: ["workspace"], requiredTools: [], requiredAgentKinds: [] }, now);
    Object.assign(env.host.state.get("dotSessions", env.session().id)!, { skillSnapshot: [old] });
    const { id: _id, contentHash: _hash, createdAt: _created, updatedAt: _updated, ...packageInput } = old;
    env.host.run("user", { type: "skill.install", payload: { package: normalizeSkillPackage({ ...packageInput, version: "2.0", body: "新正文", resources: { "new.md": "新资源" } }, now) } });
    env.send("任务");
    await env.settle();
    const native = env.driver.session;
    native.emit({ type: "turn.started" }); native.confirm();
    await env.settle();
    native.emit({ type: "reseed.requested", requestId: "hook1", trigger: "compact" });
    await env.settle();
    expect(native.reseedAnswers[0]!.text).toContain(old.contentHash);
    expect(native.reseedAnswers[0]!.text).toContain("ref.md");
    expect(env.session().skillSnapshot).toEqual([old]);
    expect(env.session().skillSnapshot[0]!.resources["ref.md"]).toBe("旧资源");
    expect(env.host.internalErrors).toEqual([]);
  } finally { await env.rt.stop(); }
});

test("原生补发失败不确认规则版本或记成已送达", async () => {
  const env = await externalEnv({ driver: new FakeBrainDriver("codex", CLAUDE_LIKE) });
  try {
    env.send("任务"); await env.settle();
    const native = env.driver.session;
    native.emit({ type: "turn.started" }); native.confirm(); await env.settle();
    Object.assign(env.host.state.get("dotSessions", env.session().id)!, { replyStyleVersion: 0 });
    native.respondReseed = async () => { throw new Error("合成补发失败"); };
    const before = env.messages().length;
    native.emit({ type: "reseed.requested", requestId: "failed-hook", trigger: "compact" });
    await env.settle();
    expect(env.session().replyStyleVersion).toBe(0);
    expect(env.messages()).toHaveLength(before);
    expect(env.logger.lines.join("\n")).toContain("合成补发失败");
  } finally { await env.rt.stop(); }
});

test("API手动压缩继承完整Skill包，用户新会话才绑定目录新版本", async () => {
  const env = await createDotEnv();
  try {
    const oldId = env.sessionId();
    const makePackage = (version: string) => normalizeSkillPackage({ skillId: "fixed", version, title: "方法", description: "按需读", body: `正文${version}`, resources: { "ref.md": `资源${version}` }, roles: ["specialist"], targetKinds: ["workspace"], requiredTools: [], requiredAgentKinds: [] }, env.host.clock.now());
    const old = makePackage("1.0"), newer = makePackage("2.0");
    env.host.mutate((draft) => { draft.put("skillPackages", old); draft.put("skillPackages", newer); draft.update("dots", env.dotId, { skillIds: ["fixed"] }); draft.update("dotSessions", oldId, { skillSnapshot: [old] }); });
    env.faux.setResponses([fauxAssistantMessage("完成"), fauxAssistantMessage("没有新记忆"), fauxAssistantMessage("摘要：完成任务")]);
    env.send("任务"); await env.idle();
    const request = env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    expect(request.status).toBe("accepted");
    await env.idle();
    expect(env.sessionId()).not.toBe(oldId);
    expect(env.host.state.get("dotSessions", env.sessionId())!.skillSnapshot).toEqual([old]);
    const rotated = env.host.run("dot.session.start_new", { dotId: env.dotId });
    expect(rotated.status).toBe("accepted");
    await env.idle();
    expect(env.host.state.get("dotSessions", env.sessionId())!.skillSnapshot).toEqual([newer]);
    expect(env.effectErrors).toEqual([]);
  } finally { await env.manager.stop(); }
});
