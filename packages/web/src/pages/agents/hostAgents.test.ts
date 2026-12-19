// SPDX-License-Identifier: GPL-3.0-or-later
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { AgentCapabilities, CommandBody, DEFAULT_SETTINGS, codexCapabilities } from "@opendots/contracts";
import type { Agent, AgentRuntime, DotListItem } from "@opendots/contracts";
import { QueryClient } from "@tanstack/react-query";
import { applyCacheOps, planCacheOps } from "../../api/cacheUpdates.ts";
import { commands } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import type { ListPage } from "../../api/keys.ts";
import { RequestCard } from "../../components/RequestCard.tsx";
import { links, parseHash } from "../../lib/router.ts";
import { agent, agentTurn, dot, item, request, runtime, stored, workspace } from "../../test/fixtures.ts";
import { dotSession } from "../../test/m2-f-fixtures.ts";
import { emptyPage, ssr } from "../../test/ssr.ts";
import { DotBanners } from "../dots/DotHeader.tsx";
import { DotForm } from "../dots/DotForm.tsx";
import { COMPUTER_ASSISTANT_FORM, EMPTY_CHIEF_FORM, computerAssistantForm, dotCreateBody, dotFormIssues, dotUpdateBody, formFromDot } from "../dots/dotForm.ts";
import { GENERAL_KEYS, SETTING_GROUPS, settingsProblems } from "../settings/settingsForm.ts";
import { AgentDetail } from "./AgentDetail.tsx";
import { AgentForm } from "./AgentForm.tsx";
import { AgentPanel } from "./AgentPanel.tsx";
import { AgentsPage } from "./AgentsPage.tsx";
import { HostEnvironment } from "./HostEnvironment.tsx";
import { EMPTY_AGENT_FORM, agentCreateBody, agentFormIssues, chosenRuntime, hostLevelChoices, switchExecutionKind, usableRuntimes } from "./agentForm.ts";
import { handoverDotProblem } from "./handover.ts";
import { canCleanHostEnvironment, canReopenHostEnvironment } from "./hostEnvironment.ts";

function hostRuntime(execution: Partial<AgentCapabilities["execution"]> = {}): AgentRuntime {
  const r = runtime();
  return { ...r, status: { ...r.status, capabilities: { ...codexCapabilities(), execution: { hostReadOnly: true, hostWorkspaceWrite: false, hostFullAccess: false, ...execution } } } };
}

function hostAgent(over: Partial<Agent> = {}): Agent {
  return agent({ executionKind: "host", workspaceId: null, dotId: null, workOrderId: null, title: "查询磁盘空间", status: "stopped", sessionLoaded: false, hostEnvironment: { generation: 1, state: "ready", error: null }, ...over });
}

function renderHost(a: Agent) {
  return ssr((qc) => {
    qc.setQueryData(qk.agent(a.id), a);
    qc.setQueryData(qk.agents({}), { items: [a] });
    qc.setQueryData(qk.workspaces(), emptyPage);
    qc.setQueryData(qk.projects(), emptyPage);
    qc.setQueryData(qk.workOrders(), emptyPage);
    qc.setQueryData(qk.agentTurns(a.id), { items: [agentTurn({ agentId: a.id, checkpointCommit: "old-project-commit", checkRunId: "old-project-check", report: { status: "done", summary: "可用空间 12 GiB", changes: "", openIssues: "", decisionsNeeded: "" } })] });
    qc.setQueryData(qk.agentItems(a.id), { pages: [{ items: [item({ type: "assistant_message", text: "正在查询系统信息", agentId: a.id, turnId: "turn_1" })] }], pageParams: [null] });
    qc.setQueryData(qk.agentHostEnvironment(a.id), { agentId: a.id, environmentGeneration: 1, state: "ready", path: "/data/host-work/a/env-1", workPath: "/data/host-work/a/env-1/work", outputPath: "/data/host-work/a/env-1/output", bytes: 2048, error: null });
  });
}

describe("电脑任务新建表单", () => {
  it("从项目切换时回到只读和关闭联网，不继承共用工作区或改动范围", () => {
    const f = switchExecutionKind({ ...EMPTY_AGENT_FORM, preset: "full_access", network: true, changeScope: "src/**", allowSharedWrite: true }, "host");
    expect(f).toMatchObject({ executionKind: "host", preset: "read_only", network: false, changeScope: "", allowSharedWrite: false });
    expect(switchExecutionKind(f, "workspace").preset).toBe("workspace_write");
  });

  it("零项目也能提交明确的host目标，不接受表单中残留的项目写入选项", () => {
    const rt = hostRuntime();
    const f = { ...switchExecutionKind(EMPTY_AGENT_FORM, "host"), title: "查磁盘", brief: "查询容量", allowSharedWrite: true, changeScope: "/home/**" };
    expect(agentFormIssues(f, [], { runtimes: [rt], runtime: rt })).toEqual([]);
    const body = agentCreateBody(f, "stale-workspace", rt.id);
    expect(body).toMatchObject({ target: { kind: "host" }, preset: "read_only", network: false, changeScope: null, allowSharedWrite: false });
    expect(body).not.toHaveProperty("workspaceId");
    expect(body).not.toHaveProperty("cwd");
    expect(CommandBody.safeParse({ type: "agent.create", payload: body }).success).toBe(true);
    const projectForm = { ...EMPTY_AGENT_FORM, projectId: "prj_1", workspaceId: "ws_1", title: "项目任务", brief: "读代码" };
    expect(agentFormIssues(projectForm, [workspace()])).toEqual([]);
    expect(agentCreateBody(projectForm, "ws_1").target).toEqual({ kind: "workspace", workspaceId: "ws_1" });
    expect(agentFormIssues({ ...projectForm, workspaceId: "" }, []).map((x) => x.field)).toContain("workspaceId");
  });

  it("只根据检测能力开放host，不把旧Codex能力或缺失runtime当成支持", () => {
    const good = hostRuntime();
    const legacy = runtime({ id: "rt:legacy", name: "旧条目" });
    const disabled = { ...good, id: "rt:off", enabled: false };
    expect(usableRuntimes([legacy, disabled, good], "host").map((r) => r.id)).toEqual([good.id]);
    expect(chosenRuntime(usableRuntimes([legacy, good], "host"), legacy.id, legacy.id)?.id).toBe(good.id);
    const oldCaps = { ...codexCapabilities() } as Partial<AgentCapabilities>;
    delete oldCaps.execution;
    expect(AgentCapabilities.parse(oldCaps).execution).toEqual({ hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false });
    const f = { ...switchExecutionKind(EMPTY_AGENT_FORM, "host"), title: "t", brief: "b" };
    expect(agentFormIssues(f, [], { runtimes: undefined, runtime: null }).map((x) => x.field)).toEqual(["runtimeId"]);
    expect(agentFormIssues({ ...f, preset: "full_access" }, [], { runtimes: [good], runtime: good }).map((x) => x.field)).toEqual(["preset"]);
    expect(hostLevelChoices(good, false).map((c) => [c.level, c.actual])).toEqual([["read_only", "read_only"], ["ask", "read_only"], ["workspace_write", null], ["full_access", null]]);
    expect(hostLevelChoices(hostRuntime({ hostWorkspaceWrite: true, hostFullAccess: true }), false).every((c) => c.actual !== null)).toBe(true);
  });

  it("轻量助手只显示通过预览探测的电脑任务档位，按原档位提供每步审批", () => {
    const base = hostRuntime({ hostWorkspaceWrite: true, hostFullAccess: true });
    const linux: AgentRuntime = { ...base, kind: "builtin", status: { ...base.status, state: "ready",
      supportedLevels: ["read_only", "ask", "workspace_write", "full_access"],
      sandbox: { mode: "bwrap", available: true, reason: null },
    } };
    expect(usableRuntimes([linux], "host")).toHaveLength(1);
    expect(hostLevelChoices(linux, false).map((c) => c.actual)).toEqual(["read_only", "ask", "workspace_write", "full_access"]);
    const windows: AgentRuntime = { ...linux, status: { ...linux.status, sandbox: { mode: "windows_mxc", available: true, reason: null } } };
    expect(usableRuntimes([windows], "host")).toHaveLength(1);
    expect(hostLevelChoices(windows, false).map((c) => c.actual)).toEqual(["read_only", "ask", "workspace_write", null]);
    expect(hostLevelChoices(windows, true).every((c) => c.actual === null)).toBe(true);
    expect(usableRuntimes([{ ...windows, status: { ...windows.status, capabilities: null } }], "host")).toEqual([]);
  });

  it("真实表单隐藏项目、worktree和改动范围，权限写清实际限制并默认只读", () => {
    const rt = hostRuntime();
    const render = ssr((qc) => {
      qc.setQueryData(qk.system(), { runtimes: [runtime({ id: "rt:unsupported", name: "不支持的智能体" }), rt], codex: { models: [] } });
      qc.setQueryData(qk.projects(), emptyPage);
      qc.setQueryData(qk.workspaces(), emptyPage);
    });
    const html = render(createElement(AgentForm, { initialKind: "host" }));
    expect(html).toContain('data-value="host" aria-checked="true"');
    expect(html).toContain("无需项目或工作区");
    expect(html).not.toContain("选一个项目");
    expect(html).not.toContain("新开 worktree");
    expect(html).not.toContain("改动范围（可选）");
    expect(html).not.toContain("不支持的智能体");
    expect(html).toContain("仅工作目录可写");
    expect(html).toContain("不等于管理员");
    expect(html).toContain("实际使用只读权限");
    const radios = [...html.matchAll(/<input[^>]*name="preset"[^>]*>/g)].map((m) => m[0]);
    expect(radios).toHaveLength(4);
    expect(radios[0]).toContain('checked=""');
    expect(radios[2]).toContain('disabled=""');
    expect(radios[3]).toContain('disabled=""');
    expect(render(createElement(AgentForm))).toContain("选一个项目");
  });
});

describe("电脑助手Dot和接管", () => {
  it("只有已登录Codex、没有API配置时，模板优先选核对通过的大脑并沿用默认模型，普通新建仍用API", () => {
    const codex = runtime();
    const bad = { ...codex, id: "rt:unchecked", status: { ...codex.status, dotToolCheck: null } };
    const loggedOut = { ...codex, id: "rt:logged-out", status: { ...codex.status, state: "needs_auth" as const } };
    const options = [bad, loggedOut, codex];
    const f = computerAssistantForm(options, bad.id);
    expect(f).toMatchObject({ brainKind: "codex", runtimeId: codex.id, brainModel: "", readOnlyCommandsAck: false, projectIds: [], allowHostAgents: false });
    expect(dotFormIssues(f)).toEqual([]);
    const body = dotCreateBody(f);
    expect(body.model).toBeNull();
    expect(body.brain).toMatchObject({ kind: "codex", runtimeId: codex.id, model: null });
    expect(CommandBody.safeParse({ type: "dot.create", payload: body }).success).toBe(true);
    expect(computerAssistantForm([bad, loggedOut]).brainKind).toBe("api");
    const render = ssr((qc) => {
      qc.setQueryData(qk.settings(), { ...DEFAULT_SETTINGS, providers: [], codex: { ...DEFAULT_SETTINGS.codex, defaultModel: "existing-codex-model" } });
      qc.setQueryData(qk.runtimes(), { items: options });
      qc.setQueryData(qk.projects(), emptyPage);
    });
    const html = render(createElement(DotForm, { create: { template: "computer-assistant" } }));
    expect(html).not.toContain("模型编号");
    expect(html).not.toContain("密钥名");
    expect(html).toContain('name="brain" checked=""');
    expect(html).toContain('value="电脑助手"');
    expect(render(createElement(DotForm))).toContain("模型编号");
  });

  it("模板需要主动创建、无项目可保存，使用模板不授权电脑；总Dot不输出host开关", () => {
    const f = { ...COMPUTER_ASSISTANT_FORM, modelId: "model" };
    expect(dotFormIssues(f)).toEqual([]);
    expect(dotCreateBody(f)).toMatchObject({ projectIds: [], permissionCeiling: "read_only" });
    expect(dotCreateBody(f)).not.toHaveProperty("allowHostAgents");
    expect(dotCreateBody({ ...EMPTY_CHIEF_FORM, allowHostAgents: true })).not.toHaveProperty("allowHostAgents");
    const d = dot({ projectIds: [] });
    expect(formFromDot(d).allowHostAgents).toBe(false);
    expect(dotUpdateBody(d, { ...formFromDot(d), allowHostAgents: true })).toEqual({ allowHostAgents: true });
    const href = links.newDot({ template: "computer-assistant" });
    expect(parseHash(href)).toMatchObject({ creating: true, create: { template: "computer-assistant" } });
    const render = ssr((qc) => qc.setQueryData(qk.projects(), emptyPage));
    const html = render(createElement(DotForm, { create: { template: "computer-assistant" } }));
    expect(html).toContain('aria-label="允许电脑任务"');
    expect(html).toContain("配置大脑后提交，才会创建 Dot");
    expect(html).toContain('value="电脑助手"');
    expect(render(createElement(DotForm, { dot: dot({ role: "chief" }) }))).not.toContain('aria-label="允许电脑任务"');
  });

  it("接管host只查允许电脑任务、权限和V6工具，不要求绑定项目", () => {
    const a = hostAgent();
    const d: DotListItem = { ...dot({ projectIds: [], allowHostAgents: true }), toolsetVersion: 6, compactionTrigger: null, contextWindow: 200_000 };
    expect(handoverDotProblem(a, d, "irrelevant-project")).toBeNull();
    expect(handoverDotProblem(a, { ...d, allowHostAgents: false }, null)).toContain("没有开启");
    expect(handoverDotProblem(a, { ...d, toolsetVersion: 5 }, null)).toContain("新开会话");
    expect(handoverDotProblem(a, { ...d, role: "chief" }, null)).toContain("总 Dot");
    const render = ssr();
    const html = render(createElement(DotBanners, { dot: d, current: dotSession({ toolsetVersion: 5 }) }));
    expect(html).toContain("新开会话接替后才能派发电脑任务");
    expect(html).toContain(">新开会话</button>");
    expect(render(createElement(DotBanners, { dot: d, current: dotSession({ toolsetVersion: 6 }) }))).not.toContain("派发电脑任务");
  });
});

describe("电脑任务详情、环境和缓存", () => {
  it("没有工作区的列表、详情和抽屉正常显示；沿用消息与汇报，隐藏项目检查和Git提交", () => {
    const a = hostAgent({ preset: "workspace_write" });
    const render = renderHost(a);
    const detail = render(createElement(AgentDetail, { agentId: a.id, filter: {} }));
    expect(detail).toContain("电脑任务");
    expect(detail).toContain("仅工作目录可写");
    expect(detail).toContain("工作目录就绪");
    expect(detail).toContain("/data/host-work/a/env-1/work");
    expect(detail).toContain("2.0 KB");
    expect(detail).toContain("正在查询系统信息");
    expect(detail).toContain("可用空间 12 GiB");
    expect(detail).not.toContain("old-project-commit");
    expect(detail).not.toContain("起点提交");
    expect(detail).not.toContain('class="ag-t-kind">项目检查');
    expect(render(createElement(AgentsPage, { route: { page: "agents", agentId: null, filter: {} } }))).toContain("电脑任务");
    expect(render(createElement(AgentPanel, { agentId: a.id }))).toContain("工作目录就绪");
  });

  it("清理必须显式触发，运行或尚有会话进程时禁用；清理后提供新环境重开并阻止直接续发", () => {
    const stopped = hostAgent();
    expect(canCleanHostEnvironment(stopped)).toBe(true);
    expect(canCleanHostEnvironment(hostAgent({ status: "completed" }))).toBe(true);
    expect(canCleanHostEnvironment(hostAgent({ status: "running", sessionLoaded: true }))).toBe(false);
    expect(canCleanHostEnvironment(hostAgent({ status: "idle", sessionLoaded: true }))).toBe(false);
    expect(commands.agentEnvironmentClean("ag/a")).toEqual({ method: "POST", path: "/agents/ag%2Fa/host-environment/clean", body: {} });
    const cleaned = hostAgent({ hostEnvironment: { generation: 1, state: "cleaned", error: null } });
    expect(canCleanHostEnvironment(cleaned)).toBe(false);
    expect(canReopenHostEnvironment(cleaned)).toBe(true);
    const html = renderHost(cleaned)(createElement(AgentDetail, { agentId: cleaned.id, filter: {} }));
    expect(html).toContain("新环境重新打开");
    expect(html).toContain("以前的工作文件不会恢复");
    expect(html).toContain("工作环境不可用");
    expect(html).not.toContain("/data/host-work/a/env-1/work");
    const running = hostAgent({ status: "running", sessionLoaded: true });
    const env = renderHost(running)(createElement(HostEnvironment, { a: running }));
    expect(env).toMatch(/<button[^>]*disabled=""[^>]*>清理工作文件<\/button>/);
  });

  it("同代GET检测的磁盘失踪/校验异常优先于ready快照，旧代结果不能覆盖当前状态", () => {
    const a = hostAgent();
    const render = (state: string, generation: number, entity = a) => ssr((qc) => {
      qc.setQueryData(qk.agentHostEnvironment(a.id), { agentId: a.id, environmentGeneration: generation, state, path: null, workPath: null, outputPath: null, bytes: null, error: "目录归属核对失败" });
    })(createElement(HostEnvironment, { a: entity }));
    for (const [state, text] of [["missing", "工作目录丢失"], ["invalid", "工作目录校验失败"]]) {
      const html = render(state!, 1);
      expect(html).toContain(text);
      expect(html).toContain("目录归属核对失败");
      expect(html).not.toContain("工作目录就绪");
    }
    expect(render("missing", 2)).toContain("工作目录就绪");
    expect(render("invalid", 1)).toMatch(/<button[^>]*disabled=""[^>]*>清理工作文件<\/button>/);
    const cleaned = hostAgent({ hostEnvironment: { generation: 1, state: "cleaned", error: null } });
    expect(render("missing", 1, cleaned)).toContain("工作文件已清理");
    expect(render("missing", 1, cleaned)).not.toContain("目录归属核对失败");
  });

  it("host快照不塞进工作区，环境变化使磁盘详情过期；新排队原因以中文展示", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, staleTime: Infinity } } });
    const a = hostAgent();
    qc.setQueryData(qk.agents(), emptyPage);
    qc.setQueryData(qk.agent(a.id), a);
    qc.setQueryData(qk.workspaces(), emptyPage);
    qc.setQueryData(qk.agentHostEnvironment(a.id), { state: "ready" });
    applyCacheOps(qc, planCacheOps(stored({ type: "agent.updated", payload: { ...a, hostEnvironment: { generation: 1, state: "cleaning", error: null } } })));
    expect(qc.getQueryData<ListPage<Agent>>(qk.agents())!.items[0]!.workspaceId).toBeNull();
    expect(qc.getQueryData(qk.workspaces())).toEqual(emptyPage);
    expect(qc.getQueryState(qk.agentHostEnvironment(a.id))?.isInvalidated).toBe(true);
    for (const [reason, text] of [["host_environment", "电脑任务工作目录正在准备"], ["host_concurrency", "电脑任务并发名额已满"], ["host_write_lock", "等待其他写入任务"]] as const) {
      const queued = hostAgent({ status: "queued", queuedReason: reason });
      expect(renderHost(queued)(createElement(AgentDetail, { agentId: queued.id, filter: {} }))).toContain(text);
    }
    expect(GENERAL_KEYS).toContain("maxConcurrentHostAgents");
    expect(SETTING_GROUPS.flatMap((g) => g.fields).find((f) => f.path === "maxConcurrentHostAgents")?.min).toBe(1);
    expect(settingsProblems({ ...DEFAULT_SETTINGS, maxConcurrentHostAgents: 0 }).join(" ")).toContain("电脑任务");
  });

  it("电脑任务的完全访问审批说明实际主机权限，不把完全访问写成管理员", () => {
    const r = request({ kind: "spawn_approval", data: { executionKind: "host", preset: "full_access", effectiveNetwork: true, network: false }, body: "整理下载目录" });
    const html = ssr()(createElement(RequestCard, { request: r }));
    expect(html).toContain("电脑任务");
    expect(html).toContain("不等于管理员");
    expect(html).toContain("不能保证关闭联网");
  });
});
