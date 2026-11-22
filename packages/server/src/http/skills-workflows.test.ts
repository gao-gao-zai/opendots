// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { normalizeSkillPackage } from "../../../core/src/skill-catalog.ts";
import { fx } from "../store/fixtures.ts";
import { makeHarness } from "./test-helpers.ts";

describe("Skills、模型资料和工作流 HTTP", () => {
  it("JSON Skill 导入由服务器生成标识/摘要，不允许路径穿越、伪造摘要及覆盖既有版本", async () => {
    const h = await makeHarness();
    const input = { skillId: "my-skill", version: "1.0", title: "调查", description: "先查证据", body: "读取项目事实。", resources: { "references/check.md": "检查说明" } };
    const good = await h.request("POST", "/api/v1/skills", { body: { commandId: "install-1", package: input } });
    expect(good.status).toBe(200);
    const installed = normalizeSkillPackage(input, h.clock.now());
    expect(h.sink.last?.body).toEqual({ type: "skill.install", payload: { package: installed } });
    const before = h.sink.commands.length;
    for (const bad of [{ ...input, resources: { "../secret": "no" } }, { ...input, contentHash: "0".repeat(64) }]) {
      expect((await h.request("POST", "/api/v1/skills", { body: { commandId: "install-bad", package: bad } })).status).toBe(400);
    }
    expect(h.sink.commands).toHaveLength(before);
    h.store.append({ type: "skill_package.updated", payload: installed });
    expect((await h.request("POST", "/api/v1/skills", { body: { commandId: "install-conflict", package: { ...input, body: "不同内容" } } })).status).toBe(409);
    expect((await h.request("POST", `/api/v1/skills/${encodeURIComponent(installed.id)}/enabled`, { body: { commandId: "disable-1", enabled: false, id: "other" } })).status).toBe(200);
    expect(h.sink.last?.body).toEqual({ type: "skill.set_enabled", payload: { id: installed.id, enabled: false } });
  });

  it("查询保留Skill版本/用户资料和完整产物，工作流列表按任务单筛选", async () => {
    const h = await makeHarness();
    h.store.append({ type: "skill_package.updated", payload: fx.skillPackage({ enabled: false }) });
    h.store.append({ type: "model_profile.updated", payload: fx.modelProfile({ userNotes: "用户覆盖" }) });
    h.store.append({ type: "workflow.updated", payload: fx.workflow() });
    h.store.append({ type: "workflow.updated", payload: fx.workflow({ id: "wf_2", workOrderId: "wo_2" }) });
    h.store.append({ type: "workflow_artifact.recorded", payload: fx.workflowArtifact() });
    const json = async (url: string) => { const r = await h.request("GET", "/api/v1" + url); expect(r.status).toBe(200); return r.json(); };
    expect(await json("/skills")).toMatchObject({ items: [{ id: "skill:test@1", enabled: false }] });
    expect(await json("/model-profiles")).toMatchObject({ items: [{ userNotes: "用户覆盖" }] });
    expect(await json("/workflows?workOrderId=wo_1")).toMatchObject({ items: [{ id: "wf_1" }] });
    expect(await json("/workflows/wf_1/artifacts")).toMatchObject({ items: [{ id: "wfa_1", body: fx.workflowArtifact().body }] });
    expect(await json("/workflow-artifacts/wfa_1")).toEqual(fx.workflowArtifact());
    expect((await h.request("GET", "/api/v1/workflows/missing/artifacts")).status).toBe(404);
  });

  it("工作流推进路径绑定id，新增读接口进入OpenAPI", async () => {
    const h = await makeHarness();
    const result = await h.request("POST", "/api/v1/workflows/wf_1/advance", { body: { commandId: "advance-1", workflowId: "wrong", dotId: "dot_1", action: "start_design", operationKey: "design-once" } });
    expect(result.status).toBe(200);
    expect(h.sink.last?.body).toEqual({ type: "workflow.advance", payload: { workflowId: "wf_1", dotId: "dot_1", action: "start_design", operationKey: "design-once" } });
    const spec = await (await h.request("GET", "/api/v1/openapi.json")).json() as { paths: Record<string, unknown> };
    for (const path of ["/skills", "/model-profiles", "/workflows", "/workflows/{id}/artifacts", "/workflow-artifacts/{id}"]) expect(Object.keys(spec.paths).some((key) => key.endsWith(path))).toBe(true);
  });
});
