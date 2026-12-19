// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { Responsibility } from "@opendots/contracts";
import { CoreSim, createDot, setupA } from "./m2-a-helpers.ts";

const profile: Responsibility = {
  version: 0, template: "computer", examples: "排查占用", exclusions: "不删除",
  defaultDuty: "盘点", defaultProjects: [], defaultMachines: [],
};

describe("专业 Dot 推荐偏好", () => {
  it("零项目同名建档不会授权电脑任务", () => {
    const s = new CoreSim();
    const one = createDot(s, { name: "同名", responsibility: profile });
    const two = createDot(s, { name: "同名", responsibility: profile });
    expect(one).not.toBe(two);
    expect(s.get("dots", one)).toMatchObject({ responsibility: { ...profile, version: 1 }, allowHostAgents: false, projectIds: [] });
    expect(s.try("user", { type: "dot.update", payload: { dotId: one, responsibility: { ...profile, version: 1, defaultMachines: [null] } } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.get("dots", one).allowHostAgents).toBe(false);
  });

  it("拒绝过期版本、无权项目和总 Dot，解绑后不复活旧默认", () => {
    const { s, spec, chief, projectId } = setupA();
    const update = (dotId: string, responsibility: Responsibility) => s.try("user", { type: "dot.update", payload: { dotId, responsibility } });
    expect(update(chief, profile)).toMatchObject({ ok: false, code: "forbidden" });
    expect(update(spec, { ...profile, defaultProjects: ["unbound"] })).toMatchObject({ ok: false, code: "bad_request" });
    expect(update(spec, { ...profile, defaultProjects: [projectId] })).toMatchObject({ ok: true });
    expect(update(spec, profile)).toMatchObject({ ok: false, code: "conflict" });
    for (const projectIds of [[], [projectId]]) s.run("user", { type: "dot.update", payload: { dotId: spec, projectIds } });
    expect(s.get("dots", spec).responsibility).toMatchObject({ version: 3, defaultProjects: [] });
  });
});
