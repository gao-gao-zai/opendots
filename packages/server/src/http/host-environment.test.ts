// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { makeHarness } from "./test-helpers.ts";

describe("电脑任务工作环境 HTTP", () => {
  it("只按已登记Agent读取目录，项目任务不适用，未配对不能读", async () => {
    const ids: string[] = [];
    const h = await makeHarness({ hostEnvironment: async (agent) => {
      ids.push(agent.id);
      return { agentId: agent.id, environmentGeneration: 2, state: "ready", path: "/data/host-work/a/env-2", workPath: "/data/host-work/a/env-2/work", outputPath: "/data/host-work/a/env-2/output", bytes: 12, error: null };
    } });
    h.store.append({ type: "agent.updated", payload: fx.agent({ id: "ag_host", executionKind: "host", workspaceId: null, hostEnvironment: { generation: 2, state: "ready", error: null } }) });
    h.store.append({ type: "agent.updated", payload: fx.agent({ id: "ag_project" }) });
    const r = await h.request("GET", "/api/v1/agents/ag_host/host-environment?path=C%3A%5C");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ agentId: "ag_host", environmentGeneration: 2, workPath: "/data/host-work/a/env-2/work" });
    expect(ids).toEqual(["ag_host"]);
    expect((await h.request("GET", "/api/v1/agents/ag_project/host-environment")).status).toBe(400);
    expect((await h.request("GET", "/api/v1/agents/ag_host/host-environment", { cookie: null })).status).toBe(401);
  });

  it("显式清理只提交路径中的Agent编号，不允许请求指定要删的磁盘路径", async () => {
    const h = await makeHarness();
    const r = await h.request("POST", "/api/v1/agents/ag_host/host-environment/clean", { body: { commandId: "clean-host-1", agentId: "ag_other", path: "C:\\" } });
    expect(r.status).toBe(200);
    expect(h.sink.commands.at(-1)?.body).toEqual({ type: "agent.environment.clean", payload: { agentId: "ag_host" } });
  });
});
