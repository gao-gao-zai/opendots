// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 U2 块（m7-spec 8.3、13.2，接 N1）：没有沙箱的服务器在网页上的写法。
// 新建 Agent 表单：只剩完全访问、写明风险（和 core 的 noSandboxRiskText 一字不差，网页直接新建就算批准）；
// 还没探测完的写明"探测成用不了还要批卡片"；合并卡在"不跑检查直接合并"时写是哪台服务器的沙箱用不了；
// 刚发出去的 clone 在进度里出现之前写"等服务器开始"。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { codexCapabilities } from "@opendots/contracts";
import type { MachineFacts, MachineView, Merge, Project } from "@opendots/contracts";
import { qk } from "./api/keys.ts";
import { mergeSkip } from "./i18n/zh.ts";
import {
  EMPTY_AGENT_FORM,
  agentFormIssues,
  hostLevelChoices,
  levelChoices,
  noSandboxOf,
  noSandboxRiskText,
  onlyFullAccess,
} from "./pages/agents/agentForm.ts";
import { MergeRow, mergeSkipMachine } from "./pages/dots/drawer/rows.tsx";
import { CloneProgress } from "./pages/settings/ProjectCreate.tsx";
import { runtime, workspace } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

const AT = "2026-11-29T00:00:00.000Z";

function machine(sandbox: MachineFacts["sandbox"] | "no_facts", name = "gpu1"): Pick<MachineView, "name" | "facts"> {
  if (sandbox === "no_facts") return { name, facts: null };
  return { name, facts: { sandbox } as MachineFacts };
}

const remoteCodex = runtime({ id: "rt:codex@mch_1", name: "Codex@gpu1", source: "machine", machineId: "mch_1" });
const remoteClaude = runtime({ id: "rt:claude@mch_1", kind: "claude", name: "Claude@gpu1", source: "machine", machineId: "mch_1" });

describe("新建 Agent：没有沙箱的服务器（8.3，接 N1）", () => {
  it("探测成用不了：写明哪台、为什么，风险和 core 的批准卡一字不差", () => {
    const ns = noSandboxOf(machine({ state: "unavailable", reason: "没有 bubblewrap\n  (bwrap: not found)" }), remoteCodex);
    expect(ns).toEqual({
      state: "unavailable",
      where: "服务器 gpu1 上 Codex 的沙箱用不了（没有 bubblewrap (bwrap: not found)）",
      risk:
        "服务器 gpu1 上 Codex 的沙箱用不了（没有 bubblewrap (bwrap: not found)）。这个 Agent 会用完全访问在服务器上跑，能读写你账号在服务器上能碰的所有文件，包括 OpenDots 的助手和别的 Agent 的汇报令牌；它也能改到这台服务器上别的工作区。",
    });
    expect(noSandboxRiskText("X")).toMatch(/^X。这个 Agent 会用完全访问在服务器上跑/);
    // 原因太长照 core 的 clip 截断
    const long = noSandboxOf(machine({ state: "unavailable", reason: "x".repeat(400) }), remoteCodex);
    expect(long?.state === "unavailable" && long.where).toContain("（已截断，共 400 字）");
  });

  it("还没探测完（facts 或 sandbox 为 null）是 probing；能用、本机、Claude 的为 null", () => {
    expect(noSandboxOf(machine(null), remoteCodex)).toEqual({ state: "probing", name: "gpu1" });
    expect(noSandboxOf(machine("no_facts"), remoteCodex)).toEqual({ state: "probing", name: "gpu1" });
    expect(noSandboxOf(machine({ state: "ok" }), remoteCodex)).toBeNull();
    expect(noSandboxOf(null, runtime())).toBeNull();
    expect(noSandboxOf(machine({ state: "unavailable", reason: "r" }), remoteClaude)).toBeNull();
    expect(noSandboxOf(machine({ state: "unavailable", reason: "r" }), null)).toBeNull();
  });

  it("只剩完全访问一档：别的档灰掉；工作区任务、电脑任务都一样", () => {
    const ws = onlyFullAccess(levelChoices(remoteCodex, false));
    expect(ws.map((c) => [c.level, c.actual])).toEqual([["read_only", null], ["ask", null], ["workspace_write", null], ["full_access", "full_access"]]);
    const hostRt = runtime({ ...remoteCodex, status: { ...remoteCodex.status, capabilities: { ...codexCapabilities(), execution: { hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: true } } } });
    const host = onlyFullAccess(hostLevelChoices(hostRt, false));
    expect(host.filter((c) => c.actual !== null).map((c) => c.level)).toEqual(["full_access"]);
  });

  it("没选完全访问时挡提交，说法和 core 拒绝时一样；选了就能提交", () => {
    const where = "服务器 gpu1 上 Codex 的沙箱用不了（没有 bubblewrap）";
    const f = { ...EMPTY_AGENT_FORM, projectId: "prj_1", workspaceId: "ws_1", title: "t", brief: "b" };
    const wss = [workspace({ id: "ws_1", projectId: "prj_1", machineId: "mch_1" })];
    const rc = { runtimes: [remoteCodex], runtime: remoteCodex, noSandboxWhere: where };
    expect(agentFormIssues(f, wss, rc)).toEqual([{ field: "preset", text: `${where}，这台机器上的 Codex 只能用"完全访问"派活` }]);
    expect(agentFormIssues({ ...f, preset: "full_access" }, wss, rc)).toEqual([]);
    expect(agentFormIssues(f, wss, { ...rc, noSandboxWhere: null })).toEqual([]);
  });
});

describe("合并：服务器上的沙箱用不了（8.3，W1 留给 U2 的文字）", () => {
  const merge = (over: Partial<Merge> = {}): Merge => ({
    id: "mrg_1",
    projectId: "prj_r",
    dotId: "dot_1",
    workOrderId: null,
    sourceBranch: "opendots/wo_1-x",
    targetBranch: "main",
    status: "blocked",
    oldTarget: null,
    mergeCommit: null,
    tree: null,
    conflictFiles: [],
    checkRunId: null,
    tempWorkspaceId: null,
    checkedOutAt: null,
    attempt: 1,
    message: "没有合并：……你不能代用户点",
    createdAt: AT,
    updatedAt: AT,
    checkSkip: "awaiting_user",
    ...over,
  });
  const projects = [{ id: "prj_l", machineId: null }, { id: "prj_r", machineId: "mch_1" }] as Pick<Project, "id" | "machineId">[];

  it("项目在服务器上的给服务器名（名字没拉到写编号），本机的、找不到的为 null", () => {
    expect(mergeSkipMachine(merge(), projects, new Map([["mch_1", "gpu1"]]))).toBe("gpu1");
    expect(mergeSkipMachine(merge(), projects, new Map())).toBe("mch_1");
    expect(mergeSkipMachine(merge({ projectId: "prj_l" }), projects, new Map())).toBeNull();
    expect(mergeSkipMachine(merge({ projectId: "nope" }), projects, new Map())).toBeNull();
    expect(mergeSkip.confirmBody("分支 x", "main", "gpu1")).toContain("服务器 gpu1 上的沙箱能用之后");
    expect(mergeSkip.confirmBody("分支 x", "main")).toContain("装上 Codex 之后");
  });

  it("渲染：服务器上的写哪台服务器的沙箱用不了，不写本机没装 Codex", () => {
    const html = ssr((qc) => {
      qc.setQueryData(qk.projects(), { items: [{ id: "prj_r", name: "app", machineId: "mch_1", rootPath: "/srv/app" }], nextCursor: null });
      qc.setQueryData(qk.machines(), { items: [{ id: "mch_1", name: "gpu1", link: { state: "ready", reason: null, since: AT }, activity: { probe: null, connect: null, installSdk: null } }], nextCursor: null });
      qc.setQueryData(qk.workOrders({}), { items: [], nextCursor: null });
    })(createElement(MergeRow, { m: merge() }));
    expect(html).toContain("服务器 gpu1 上 Codex 的沙箱用不了，合并前的检查没有跑");
    expect(html).not.toContain("本机没有装 Codex");
  });
});

describe("clone 刚发出去（第 10 节）", () => {
  it("进度里还没有这一次：写等服务器开始，不当成进度丢了", () => {
    const html = ssr((qc) => qc.setQueryData(qk.machineClones("mch_1"), { machineId: "mch_1", items: [] }))(
      createElement(CloneProgress, { ticket: { machineId: "mch_1", effectId: "eff_1", targetPath: "/srv/app" }, projects: [] }),
    );
    expect(html).toContain("已经发出，等服务器开始 clone…");
    expect(html).not.toContain("没拿到这次 clone 的进度");
  });
});
