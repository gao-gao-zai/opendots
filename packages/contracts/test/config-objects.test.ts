// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { ObjectEdit, OBJECT_EDIT_VALUES } from "../src/config-objects.ts";

describe("独立对象固定叶子契约", () => {
  it("只接受一个确定对象、固定字段及其对应标量类型", () => {
    expect(ObjectEdit.parse({ target: "dot_1", field: "dot.patrolIntervalMin", value: null })).toEqual({ target: "dot_1", field: "dot.patrolIntervalMin", value: null });
    for (const bad of [
      { field: "provider.apiKeySecret", value: "new" }, { field: "searchSource.baseUrl", value: "test" },
      { field: "mcpServer.allowedTools", value: [] }, { field: "mcpServer.url", value: "demo" },
      { field: "machine.enabled", value: true }, { field: "dot.role", value: "chief" },
      { field: "dot.permissionCeiling", value: "full_access" }, { field: "runtime.launch.command", value: "/bin/sh" },
      { field: "runtime.modelApi.upstreamUrl", value: "https://example.invalid" },
      { field: "project.rootPath", value: "/tmp/a" }, { field: "schedule.instruction", value: "run" },
      { field: "dot.name", value: { text: "name" } }, { field: "skill.enabled", value: "true" },
      { field: "machine.maxConcurrentHostAgents", value: 17 }, { field: "dot.patrolIntervalMin", value: 4 },
      { field: "dot.budget.daily", value: 0 }, { field: "runtime.price.inputPerM", value: -1 },
    ]) expect(ObjectEdit.safeParse({ target: "dot_1", ...bad }).success).toBe(false);
    expect(ObjectEdit.safeParse({ field: "dot.name", target: "dot_1", value: "开发助手", patch: {} }).success).toBe(false);
    expect(ObjectEdit.safeParse({ field: "dot.name", target: "../dot_1", value: "开发助手" }).success).toBe(false);
    expect(ObjectEdit.safeParse({ field: "dot.name", target: "dot_1", value: "开发\n助手" }).success).toBe(false);
  });

  it("拒绝常见凭据及非有限数，不在错误里复述输入", () => {
    for (const value of ["sk-" + "a".repeat(32), "Bearer test-secret", "password=private", '{"apiKey":"private"}',
      "https://name:private@example.invalid", "-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----", "hello\u0000world"]) {
      const result = ObjectEdit.safeParse({ target: "dot_1", field: "dot.charter", value });
      expect(result.success).toBe(false);
      if (!result.success) expect(JSON.stringify(result.error.issues)).not.toContain(value);
    }
    expect(ObjectEdit.safeParse({ target: "mch_1", field: "machine.maxConcurrentHostAgents", value: Infinity }).success).toBe(false);
    expect(Object.keys(OBJECT_EDIT_VALUES)).toHaveLength(48);
  });
});
