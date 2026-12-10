// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { RuntimeBuiltin } from "@opendots/contracts";
import { sessionConfig } from "./config.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });
it("恢复保留原模型、密钥引用和限额，条目后续修改不改变会话", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "builtin-config-")); dirs.push(stateDir);
  const current = RuntimeBuiltin.parse({ model: { provider: "faux", modelId: "first", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null }, maxModelRequests: 7, maxDurationMin: 3 });
  const first = await sessionConfig({ stateDir, resume: false, current, model: "override", reasoning: "low" });
  const restored = await sessionConfig({ stateDir, resume: true, current: { ...current, maxModelRequests: 100 }, model: "changed", reasoning: "high" });
  expect(restored).toEqual(first);
  expect(restored.model?.modelId).toBe("override");
  expect(restored.maxModelRequests).toBe(7);
});
it("恢复缺失或损坏配置快照明确失败，不回退当前条目", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "builtin-config-")); dirs.push(stateDir);
  const input = { stateDir, resume: true, current: null, model: null, reasoning: null };
  await expect(sessionConfig(input)).rejects.toThrow();
  await writeFile(path.join(stateDir, "builtin-config.json"), '{"version":1,"config":false}');
  await expect(sessionConfig(input)).rejects.toThrow();
});
