// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExperienceRecord, WatchItem } from "@opendots/contracts";
import { createApiClient } from "./client.ts";
import { changeWatch, fetchWatches, previewWatch, watchDraft, watchesKey } from "./watches.ts";
import { experienceAddress, experienceCanSave, experienceVisible, experiencesKey, fetchExperiences, previewExperience } from "./experiences.ts";
import { ongoingCommandId } from "./ongoingCommand.ts";
import { WatchFields, WatchSummary } from "../pages/activity/WatchPanel.tsx";
import { WatchNotice } from "../pages/activity/WatchNotice.tsx";
import { ExperienceSummary } from "../pages/memory/ExperiencePanel.tsx";
import { GoalComposer } from "../pages/dots/GoalComposer.tsx";
import { dialogueKey } from "../pages/dots/dialogue.ts";
import { initialExperienceProject, sameExperienceProjects } from "../pages/dots/experienceSelection.ts";
import { dot } from "../test/fixtures.ts";
import { ssr } from "../test/ssr.ts";
import { activityEventInvalidates } from "./activityState.ts";

const watch: WatchItem = { id: "watch/1", dotId: "dot_1", revision: 3, status: "active", title: "额度 <b>关注</b>",
  timeZone: "Asia/Shanghai", expiresAt: 1_900_000_000_000,
  rule: { kind: "quota", sourceId: "runtime:quota-a", window: "每周", unit: "percent", threshold: 20 },
  source: "已有额度快照", lastCheckAt: null, nextCheckAt: 1_800_000_000_000,
  gap: { from: 1_700_000_000_000, to: 1_700_000_060_000, reason: "离线期间缺少上报" }, explanation: "读数过期后无法判断",
  notice: { id: "notice-a", text: "余额 <script>只作文本</script>", at: 1_700_000_000_000, read: false } };
const record: ExperienceRecord = { id: "experience/1", version: 2, state: "preview", title: "离线经验", body: "只跑离线测试 <b>规则</b>",
  scope: { kind: "project", projectId: "stable-project-a" }, scopeLabel: "同名项目 · stable-project-a",
  source: { id: "source-a", version: 1, text: "以后这个项目只跑离线测试", label: "本人明确提交" },
  expiresAt: 10_000, createdAt: 1, updatedAt: 2, notice: "经验不能授予执行权限", currentRestriction: "本轮只跑离线测试" };
afterEach(() => vi.unstubAllGlobals());

describe("S5 local-only transport", () => {
  it("keeps global and Dot lists separate and sends previews without allocating commands or refreshing quota", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const api = createApiClient({ newCommandId: () => { throw new Error("No implicit commands"); }, fetch: (async (url, init) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ enabled: true, items: [] }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch });
    await fetchWatches(api);
    await fetchWatches(api, "dot/1");
    await previewWatch(api, { dotId: watch.dotId, text: "剩余低于20%提醒我", timeZone: watch.timeZone });
    await changeWatch(api, { action: "pause", dotId: watch.dotId, id: watch.id, revision: watch.revision }, "known-command-id");
    expect(calls.map(call => call.url)).toEqual(["/api/v1/watches", "/api/v1/watches?dotId=dot%2F1", "/api/v1/watches", "/api/v1/watches"]);
    expect(calls[2]!.body).toEqual({ action: "preview", dotId: "dot_1", text: "剩余低于20%提醒我", timeZone: "Asia/Shanghai" });
    expect(calls[3]!.body).toEqual({ action: "pause", dotId: "dot_1", id: "watch/1", revision: 3, commandId: "known-command-id" });
    expect(watchesKey()).not.toEqual(watchesKey("dot_1"));
    expect(watchDraft(watch)).toEqual({ title: watch.title, timeZone: watch.timeZone, expiresAt: watch.expiresAt, rule: watch.rule });
    expect(Object.keys(watchDraft(watch))).toHaveLength(4);
  });

  it("binds experience reads and edited previews to the exact current address and previous source", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const api = createApiClient({ fetch: (async (url, init) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify(record), { headers: { "content-type": "application/json" } });
    }) as typeof fetch });
    const origin = dot({ id: "dot/a", currentSessionId: "session-a", contextGeneration: 2 });
    await fetchExperiences(api, origin);
    await previewExperience(api, origin.id, { address: experienceAddress(origin), title: record.title, body: record.body,
      sourceText: record.source.text, scope: record.scope, previousId: "old-preview" });
    expect(calls[0]!.url).toBe("/api/v1/dots/dot%2Fa/experiences?sessionId=session-a&contextGeneration=2");
    expect(calls[1]!.url).toBe("/api/v1/dots/dot%2Fa/experiences/preview");
    expect(calls[1]!.body).toMatchObject({ previousId: "old-preview", scope: { kind: "project", projectId: "stable-project-a" }, address: { sessionId: "session-a", contextGeneration: 2 } });
    expect(experiencesKey(origin)).not.toEqual(experiencesKey({ ...origin, contextGeneration: 3 }));
  });

  it("retains an unknown command ID without persisting source content", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
    const body = { action: "save", body: "PRIVATE SOURCE TEXT", revision: 1 };
    const first = ongoingCommandId("/watches", body, () => "id-one");
    expect(ongoingCommandId("/watches", body, () => "id-two")).toEqual(first);
    expect(ongoingCommandId("/watches", { ...body, revision: 2 }, () => "id-two").id).toBe("id-two");
    const create = { action: "create", draft: { title: "PRIVATE SOURCE TEXT" }, proof: "first" };
    const original = ongoingCommandId("/watches", create, () => "create-once");
    expect(ongoingCommandId("/watches", { ...create, proof: "renewed" }, () => "duplicate")).toEqual(original);
    expect(JSON.stringify([...storage])).not.toContain("PRIVATE SOURCE TEXT");
  });
});

describe("S5 presentation and scope", () => {
  it("shows source, stale-data explanation, missing checks and gaps without claiming normality", () => {
    const html = renderToStaticMarkup(createElement(WatchSummary, { item: watch }));
    for (const value of ["尚无记录", "已有额度快照", "检查缺口", "不能据此判断一切正常", "过期后无法判断", "本人主控活动", "无模型调用及付费"]) expect(html).toContain(value);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;b&gt;关注&lt;/b&gt;");
  });

  it("does not select an unknown quota account or window merely because candidates exist", () => {
    const draft = { ...watchDraft(watch), rule: { ...watch.rule, kind: "quota" as const, sourceId: "", window: "", unit: "percent" as const, threshold: 20 } };
    const html = renderToStaticMarkup(createElement(WatchFields, { draft, disabled: false, change: () => {}, preview: {
      draft, proof: null, missing: ["请选择账号"], sources: [{ id: "stable-source", name: "候选账号", platform: "合成", kind: "runtime", source: "reported", status: "ok", at: null,
        detail: "旧快照", windows: [{ label: "每周", remaining: 10, unit: "percent", resetsAt: null }], limitedUntil: null, refreshable: true }], projects: [], source: "待确认", nextCheckAt: null, explanation: "不主动刷新",
    } }));
    expect(html).toContain('<option value="" selected="">请选择已有额度来源</option>');
    expect(html).not.toContain('<option value="stable-source" selected="">');
    expect(html).not.toContain("主动刷新额度");
  });

  it("does not add a permanent form or reminder placeholder to ordinary chat", () => {
    const origin = dot();
    const render = ssr(query => {
      query.setQueryData(dialogueKey(origin), { items: [], model: { available: true, revision: "model-a" } });
      query.setQueryData(watchesKey(origin.id), { enabled: true, items: [] });
    });
    expect(render(createElement(WatchNotice, { dotId: origin.id, onOpen: () => {} }))).toBe("");
    const html = render(createElement(GoalComposer, { dot: origin, reference: null, onReferenceChange: () => {}, disabledReason: null }));
    expect(html).toContain("想聊什么，或者需要我做什么？");
    expect(html).not.toContain("关注预览"); expect(html).not.toContain("经验保存预览");
  });

  it("renders an unread reminder as a small explicit action and removes it after read", () => {
    const origin = dot();
    const render = ssr(query => query.setQueryData(watchesKey(origin.id), { enabled: true, items: [watch] }));
    const html = render(createElement(WatchNotice, { dotId: origin.id, onOpen: () => {} }));
    expect(html).toContain("查看关注提醒"); expect(html).toContain("1 项关注提醒");
    const read = ssr(query => query.setQueryData(watchesKey(origin.id), { enabled: true, items: [{ ...watch, notice: { ...watch.notice!, read: true } }] }));
    expect(read(createElement(WatchNotice, { dotId: origin.id, onOpen: () => {} }))).toBe("");
  });

  it("hides cleared source content and keeps current restrictions separate from saved experience", () => {
    const html = renderToStaticMarkup(createElement(ExperienceSummary, { item: record }));
    expect(html).toContain("拒绝保存或撤销经验不会撤销本次限制");
    expect(html).toContain("stable-project-a");
    expect(html).toContain("&lt;b&gt;规则&lt;/b&gt;");
    const cleared = { ...record, state: "invalidated" as const };
    const invalid = renderToStaticMarkup(createElement(ExperienceSummary, { item: cleared }));
    expect(invalid).toContain("来源已不可用");
    expect(invalid).not.toContain(record.title); expect(invalid).not.toContain(record.source.text); expect(invalid).not.toContain(record.body);
    expect(experienceVisible(cleared)).toBe(false);
    expect(experienceCanSave(record, 9_999)).toBe(true);
    expect(experienceCanSave(record, 10_000)).toBe(false);
    for (const state of ["rejected", "revoked", "saved", "invalidated"] as const) expect(experienceCanSave({ ...record, state }, 1)).toBe(false);
  });

  it("binds model confirmation to the shown project IDs and never chooses between same-name projects", () => {
    const first = { id: "stable-a", name: "同名项目" };
    const second = { id: "stable-b", name: "同名项目" };
    expect(initialExperienceProject([first], false)).toBe(first.id);
    expect(initialExperienceProject([first], true)).toBeUndefined();
    expect(initialExperienceProject([first, second], false)).toBeUndefined();
    expect(sameExperienceProjects([first], [second])).toBe(false);
    expect(sameExperienceProjects([], [first])).toBe(false);
    expect(sameExperienceProjects([first, second], [second, first])).toBe(true);
    for (const type of ["watch.updated", "experience.updated", "source.deleted"]) expect(activityEventInvalidates(type)).toBe(true);
  });
});
