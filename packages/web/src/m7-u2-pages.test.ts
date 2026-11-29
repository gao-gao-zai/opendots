// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 U2 块（m7-spec 13.2）：别的页面上和服务器有关的部分。项目的三种来源和 clone 进度、"在 gpu1 上"、
// 排队原因"等机器 gpu1 连上"、顶部横幅（2.6）、外部智能体按机器分组和远端条目只改三项、新建 Agent 选机器、
// Dot 设置的 hostMachineIds、电脑任务环境连不上、派活卡上的服务器和没沙箱的风险（8.3）、通知的"机器连接"一类。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { COMMAND_ROUTES, DEFAULT_SETTINGS, NOTIFICATION_CATEGORY, NOTIFY_CATEGORIES, Settings } from "@opendots/contracts";
import type { MachineView, Project } from "@opendots/contracts";
import { commands } from "./api/commands.ts";
import { qk } from "./api/keys.ts";
import { cloneUnsettled, type CloneStatusView } from "./api/machines.ts";
import { MachineBannerView } from "./components/MachineBanner.tsx";
import { RequestCard } from "./components/RequestCard.tsx";
import {
  bodyWithoutRisk,
  machineBanners,
  machineLostPrefix,
  noSandboxRiskOf,
  onMachineOf,
  queuedReasonText,
  runtimeGroups,
  runtimesOnMachine,
  spawnMachineLine,
  spawnMachineName,
} from "./lib/machineRefs.ts";
import {
  EMPTY_AGENT_FORM,
  agentCreateBody,
  formMachineId,
  hostMachineOptions,
  machineRuntimes,
  projectOptionLabel,
  switchExecutionKind,
  switchHostMachine,
} from "./pages/agents/agentForm.ts";
import { hostEnvironmentUnreachableText } from "./pages/agents/hostEnvironment.ts";
import { EMPTY_DOT_FORM, dotUpdateBody, formFromDot, hostMachineChoices, toggleHostMachine } from "./pages/dots/dotForm.ts";
import { ProjectsSettings } from "./pages/settings/ProjectsSettings.tsx";
import { RuntimesSettings } from "./pages/settings/RuntimesSettings.tsx";
import {
  EMPTY_PROJECT_FORM,
  cloneEffectId,
  cloneNameFallback,
  clonePercent,
  cloneStatusText,
  clonedProject,
  machineBlocker,
  machineOptions,
  projectCloneBody,
  projectCreateBody,
  projectFormIssues,
  projectFormReady,
  projectWhere,
} from "./pages/settings/projectForm.ts";
import { isRemoteRuntime, remoteOf, remotePatch, remotePathProblem } from "./pages/settings/remoteRuntime.ts";
import { headerAction, needsSecret, showModelRow } from "./pages/settings/runtimeForm.ts";
import { showDotToolCheck } from "./pages/settings/dotToolCheck.ts";
import { agent, dot, request, runtime, workspace } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

const AT = "2026-11-29T00:00:00.000Z";

type MachineLite = Pick<MachineView, "id" | "name" | "enabled" | "link">;
function m(id: string, name: string, state: MachineView["link"]["state"] = "ready", over: Partial<MachineLite> = {}): MachineLite {
  return { id, name, enabled: true, link: { state, reason: null, since: AT }, ...over };
}

/** 渲染用的 MachineView（只有页面读到的字段要对）。 */
function mv(id: string, name: string, state: MachineView["link"]["state"] = "ready"): MachineView {
  return { ...m(id, name, state), sshAlias: name, activity: { probe: null, connect: null, installSdk: null }, settings: { paths: {}, proxy: {}, inheritEnv: [], maxConcurrentHostAgents: 1 } } as unknown as MachineView;
}

function project(over: Partial<Project> = {}): Project {
  return {
    id: "prj_1",
    name: "app",
    rootPath: "/home/me/app",
    defaultBranch: "main",
    description: "",
    docRules: [],
    copyIgnoredFiles: [],
    isGitRepo: true,
    createdAt: AT,
    updatedAt: AT,
    machineId: null,
    ...over,
  };
}

const remoteCodex = runtime({
  id: "rt:codex@mch_1",
  name: "Codex@gpu1",
  source: "machine",
  machineId: "mch_1",
  remote: { executable: null, configDir: null, readUserSettings: null },
});
const remoteClaude = runtime({
  id: "rt:claude@mch_1",
  kind: "claude",
  name: "Claude@gpu1",
  source: "machine",
  machineId: "mch_1",
  remote: { executable: null, configDir: null, readUserSettings: false },
});

const NAMES = new Map([["mch_1", "gpu1"]]);

describe("契约：clone 的路由、通知的“机器连接”一类", () => {
  it("POST /machines/:id/clone 是 project.clone，机器编号在路径里", () => {
    const r = COMMAND_ROUTES.find((x) => x.command === "project.clone");
    expect(r).toMatchObject({ method: "POST", path: "/machines/:id/clone", params: { id: "machineId" }, tokenScope: "web" });
    expect(commands.projectClone("mch_1", { url: "https://x/y.git", targetPath: "/srv/y" })).toMatchObject({
      method: "POST",
      path: "/machines/mch_1/clone",
      body: { url: "https://x/y.git", targetPath: "/srv/y" },
    });
  });
  it("断线、清理的通知归“机器连接”，默认开着；老设置没有这一项时补上", () => {
    expect(NOTIFY_CATEGORIES).toContain("machineLink");
    expect(NOTIFICATION_CATEGORY.machine_link).toBe("machineLink");
    expect(NOTIFICATION_CATEGORY.machine_cleaned).toBe("machineLink");
    expect(DEFAULT_SETTINGS.notify.machineLink).toBe(true);
    const { machineLink: _drop, ...old } = DEFAULT_SETTINGS.notify;
    expect(Settings.parse({ ...DEFAULT_SETTINGS, notify: old }).notify.machineLink).toBe(true);
  });
});

describe("“在 gpu1 上”和排队原因（2.5）", () => {
  it("有 machineId 的写在哪台上；名字没拉到写编号；本机的为 null", () => {
    expect(onMachineOf(NAMES, "mch_1")).toBe("在 gpu1 上");
    expect(onMachineOf(NAMES, "mch_9")).toBe("在 mch_9 上");
    expect(onMachineOf(NAMES, null)).toBeNull();
  });
  it("machine_unavailable 写等哪台机器连上；别的照原来的表；不在排队的为 null", () => {
    expect(queuedReasonText(agent({ status: "queued", queuedReason: "machine_unavailable", machineId: "mch_1" }), NAMES)).toBe("等机器 gpu1 连上");
    expect(queuedReasonText(agent({ status: "queued", queuedReason: "concurrency", machineId: null }), NAMES)).toBeTruthy();
    expect(queuedReasonText(agent({ status: "running", queuedReason: null }), NAMES)).toBeNull();
  });
});

describe("顶部横幅（2.6）", () => {
  const lost = (id: string, mid: string) => agent({ id, machineId: mid, status: "failed", failReason: `${machineLostPrefix("gpu1")}，Agent 停下了` });
  it("连不上、上面有断线停下的 Agent 才显示，数的是 core 写的失败原因", () => {
    const machines = [m("mch_1", "gpu1", "offline", { link: { state: "offline", reason: "连接超时", since: AT } }), m("mch_2", "gpu2", "offline")];
    const agents = [lost("a1", "mch_1"), lost("a2", "mch_1"), agent({ id: "a3", machineId: "mch_1", status: "failed", failReason: "别的原因" }), agent({ id: "a4", machineId: "mch_1", status: "idle" })];
    const out = machineBanners(machines, agents);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ machineId: "mch_1", stopped: 2, text: "和服务器 gpu1 的连接断了（连接超时）。上面的 2 个 Agent 已停下。" });
  });
  it("重新连上就不显示；停用的写已停用", () => {
    expect(machineBanners([m("mch_1", "gpu1")], [lost("a1", "mch_1")])).toEqual([]);
    expect(machineBanners([m("mch_1", "gpu1", "offline", { enabled: false })], [lost("a1", "mch_1")])[0]!.reason).toBe("已停用");
  });
  it("渲染：一条一行，带去机器页的链接；没有就什么都不画", () => {
    const html = ssr()(createElement(MachineBannerView, { banners: machineBanners([m("mch_1", "gpu1", "offline")], [lost("a1", "mch_1")]) }));
    expect(html).toContain("machine-banner");
    expect(html).toContain("上面的 1 个 Agent 已停下。");
    expect(html).toContain("#/settings/machines/mch_1");
    expect(ssr()(createElement(MachineBannerView, { banners: [] }))).toBe("");
  });
});

describe("设置 → 项目：三种来源和 clone（2.4、第 10 节）", () => {
  const machines = [m("mch_1", "gpu1"), m("mch_2", "gpu2", "offline"), m("mch_3", "old", "ready", { enabled: false })];
  it("服务器要启用、连着才能用；下拉照样列出连不上的", () => {
    expect(machineBlocker(machines[0])).toBeNull();
    expect(machineBlocker(machines[1])).toContain("没连上");
    expect(machineBlocker(machines[2])).toContain("已停用");
    expect(machineBlocker(undefined)).toBe("先选一台服务器");
    expect(machineOptions(machines).map((o) => o.label)).toEqual(["选一台服务器", "gpu1", "gpu2（没连上）", "old（已停用）"]);
  });
  it("本机的照旧：名字和根目录填了就能登记，不带 machineId", () => {
    const f = { ...EMPTY_PROJECT_FORM, name: " app ", rootPath: "/home/me/app " };
    expect(projectFormReady(f, [])).toBe(true);
    expect(projectCreateBody(f)).toEqual({ name: "app", rootPath: "/home/me/app", description: "" });
  });
  it("服务器上已有的目录：要选连着的服务器、posix 绝对路径，请求带 machineId", () => {
    const f = { ...EMPTY_PROJECT_FORM, source: "remote_dir" as const, machineId: "mch_1", name: "app", rootPath: "/srv/app" };
    expect(projectFormReady(f, machines)).toBe(true);
    expect(projectCreateBody(f)).toEqual({ name: "app", rootPath: "/srv/app", description: "", machineId: "mch_1" });
    expect(projectFormIssues({ ...f, rootPath: "srv/app" }, machines).rootPath).toBeTruthy();
    expect(projectFormReady({ ...f, machineId: "mch_2" }, machines)).toBe(false);
  });
  it("clone：地址、目标目录必填，分支、名字可选；不合格的地址和分支当场提示", () => {
    const f = { ...EMPTY_PROJECT_FORM, source: "clone" as const, machineId: "mch_1", url: "https://github.com/me/app.git", targetPath: "/srv/app" };
    expect(projectFormReady(f, machines)).toBe(true);
    expect(projectCloneBody(f)).toEqual({ url: "https://github.com/me/app.git", targetPath: "/srv/app" });
    expect(projectCloneBody({ ...f, branch: " dev ", name: " App " })).toEqual({ url: "https://github.com/me/app.git", targetPath: "/srv/app", branch: "dev", name: "App" });
    expect(projectFormIssues({ ...f, url: "file:///etc" }, machines).url).toBeTruthy();
    expect(projectFormIssues({ ...f, branch: "-x" }, machines).branch).toBeTruthy();
    expect(projectFormIssues({ ...f, targetPath: "/" }, machines).targetPath).toBeTruthy();
    expect(projectFormReady({ ...f, targetPath: "" }, machines)).toBe(false);
    expect(cloneNameFallback("/srv/app/")).toBe("app");
  });
  it("进度：百分比、阶段、失败原因；成功后按 (机器, 目录) 找到登记上的项目", () => {
    const c: CloneStatusView = {
      effectId: "eff_1",
      commandId: "cmd_1",
      machineId: "mch_1",
      url: "https://github.com/me/app.git",
      targetPath: "/srv/app",
      state: "running",
      phase: "Receiving objects",
      percent: 42.4,
      message: null,
      rootPath: null,
      startedAt: AT,
      updatedAt: AT,
      registration: null,
      projectId: null,
    };
    expect(cloneEffectId({ machineId: "mch_1", targetPath: "/srv/app", effectId: "eff_1" })).toBe("eff_1");
    expect(cloneEffectId(null)).toBeNull();
    expect(clonePercent(c)).toBe(42);
    expect(cloneStatusText(c)).toBe("Receiving objects 42%");
    expect(cloneStatusText({ ...c, phase: null, percent: null })).toBe("正在 clone…");
    expect(cloneStatusText({ ...c, state: "failed", message: "Authentication failed" })).toBe("clone 没成，目标目录没动：Authentication failed");
    const ok = { ...c, state: "succeeded" as const, rootPath: "/srv/app", registration: "registered" as const, projectId: "prj_2" };
    expect(clonePercent(ok)).toBe(100);
    expect(cloneStatusText(ok)).toBe("clone 好了，已登记成项目");
    expect(clonedProject(ok)).toBe("prj_2");
    expect(cloneUnsettled(ok)).toBe(false);
    expect(cloneUnsettled(c)).toBe(true);
  });
  it("clone 好了不等于登记上了：照后台算的登记情况写（EDGE-3）", () => {
    const base: CloneStatusView = {
      effectId: "eff_1",
      commandId: "cmd_1",
      machineId: "mch_1",
      url: "https://github.com/me/app.git",
      targetPath: "/srv/app",
      state: "succeeded",
      phase: null,
      percent: 100,
      message: null,
      rootPath: "/srv/app",
      startedAt: AT,
      updatedAt: AT,
      registration: "pending",
      projectId: null,
    };
    // core 还没处理完：写"正在登记"，接着拉
    expect(cloneStatusText(base)).toBe("clone 好了，正在登记成项目…");
    expect(clonedProject(base)).toBeNull();
    expect(cloneUnsettled(base)).toBe(true);
    // 没登记上（服务器删了、目录不合格）：不说"已登记"，指到通知和手动登记
    const lost = { ...base, registration: "not_registered" as const };
    expect(cloneStatusText(lost)).not.toContain("已登记成项目");
    expect(cloneStatusText(lost)).toContain("没有登记成项目");
    expect(cloneStatusText(lost)).toContain("/srv/app");
    expect(clonedProject(lost)).toBeNull();
    expect(cloneUnsettled(lost)).toBe(false);
    // 目录早就登记过：链到那个项目，但不说是这次登记的
    const existing = { ...base, registration: "existing" as const, projectId: "prj_old" };
    expect(cloneStatusText(existing)).toContain("没有重复登记");
    expect(clonedProject(existing)).toBe("prj_old");
  });
  it("渲染：列表写“在 gpu1 上”；登记表单有三种来源", () => {
    const fill = (qc: QueryClient) => {
      qc.setQueryData(qk.projects(), { items: [project(), project({ id: "prj_2", name: "remote-app", machineId: "mch_1", rootPath: "/srv/app" })], nextCursor: null });
      qc.setQueryData(qk.machines(), { items: [mv("mch_1", "gpu1")], nextCursor: null });
    };
    const list = ssr(fill)(createElement(ProjectsSettings, { itemId: "prj_2" }));
    expect(list).toContain("在 gpu1 上 · /srv/app");
    expect(list).toContain("/home/me/app");
    const form = ssr(fill)(createElement(ProjectsSettings, { itemId: "new" }));
    for (const s of ["本机", "服务器上已有的目录", "在服务器上 clone", "根目录"]) expect(form, s).toContain(s);
  });
  it("项目副标题：本机的只写目录", () => {
    expect(projectWhere(project(), NAMES)).toBe("/home/me/app");
    expect(projectWhere(project({ machineId: "mch_1", rootPath: "/srv/app" }), NAMES)).toBe("在 gpu1 上 · /srv/app");
  });
});

describe("新建 Agent：机器（11.1、13.2）", () => {
  const projects = [project(), project({ id: "prj_2", machineId: "mch_1" })];
  it("工作区任务看项目在哪台机器上，电脑任务看选的机器", () => {
    expect(formMachineId({ executionKind: "workspace", machineId: "", projectId: "prj_2" }, projects)).toBe("mch_1");
    expect(formMachineId({ executionKind: "workspace", machineId: "", projectId: "prj_1" }, projects)).toBeNull();
    expect(formMachineId({ executionKind: "host", machineId: "mch_1", projectId: "prj_1" }, projects)).toBe("mch_1");
    expect(formMachineId({ executionKind: "host", machineId: "", projectId: "prj_2" }, projects)).toBeNull();
  });
  it("条目只列这台机器的", () => {
    const local = runtime();
    expect(machineRuntimes([local, remoteCodex], "workspace", null).map((r) => r.id)).toEqual(["rt:codex"]);
    expect(machineRuntimes([local, remoteCodex], "workspace", "mch_1").map((r) => r.id)).toEqual(["rt:codex@mch_1"]);
  });
  it("换机器重选条目、模型、档位；换执行目标清掉机器", () => {
    const f = { ...EMPTY_AGENT_FORM, executionKind: "host" as const, runtimeId: "rt:codex", model: "m", preset: "full_access" as const, network: true };
    expect(switchHostMachine(f, "mch_1")).toMatchObject({ machineId: "mch_1", runtimeId: "", model: "", preset: "read_only", network: false });
    expect(switchHostMachine(f, "")).toBe(f);
    expect(switchExecutionKind({ ...f, machineId: "mch_1" }, "workspace").machineId).toBe("");
  });
  it("机器下拉：本机在前，全部服务器标状态；选着的删了也留一项", () => {
    expect(hostMachineOptions([m("mch_1", "gpu1"), m("mch_2", "gpu2", "offline")], "mch_9").map((o) => o.label)).toEqual([
      "本机",
      "服务器 gpu1",
      "服务器 gpu2（现在连不上）",
      "服务器 mch_9（找不到）",
    ]);
    expect(projectOptionLabel(project({ machineId: "mch_1" }), [mv("mch_1", "gpu1")])).toBe("app（在 gpu1 上）");
    expect(projectOptionLabel(project(), [])).toBe("app");
  });
  it("电脑任务的请求体带 machineId；本机的不带", () => {
    const f = { ...EMPTY_AGENT_FORM, executionKind: "host" as const, title: "t", brief: "b", preset: "read_only" as const };
    expect(agentCreateBody({ ...f, machineId: "mch_1" }, "").target).toEqual({ kind: "host", machineId: "mch_1" });
    expect(agentCreateBody(f, "").target).toEqual({ kind: "host" });
  });
});

describe("Dot 设置：能在哪些服务器上派电脑任务（11.1）", () => {
  const machines = [{ id: "mch_1", name: "gpu1", sshAlias: "gpu1", enabled: true }, { id: "mch_2", name: "gpu2", sshAlias: "g2", enabled: false }];
  it("照机器页的顺序列；删了的机器标出来", () => {
    const out = hostMachineChoices(machines, ["mch_2", "mch_gone"]);
    expect(out.map((c) => [c.id, c.checked, c.stale])).toEqual([
      ["mch_1", false, false],
      ["mch_2", true, false],
      ["mch_gone", true, true],
    ]);
    expect(out[1]!.hint).toBe("ssh g2（已停用）");
  });
  it("勾选保持顺序、不重复", () => {
    expect(toggleHostMachine(["a"], "b", true)).toEqual(["a", "b"]);
    expect(toggleHostMachine(["a", "b"], "a", true)).toEqual(["a", "b"]);
    expect(toggleHostMachine(["a", "b"], "a", false)).toEqual(["b"]);
  });
  it("改了才带 hostMachineIds；总 Dot 不带", () => {
    const d = dot({ allowHostAgents: true, hostMachineIds: ["mch_1"] });
    const f = formFromDot(d);
    expect(f.hostMachineIds).toEqual(["mch_1"]);
    expect(dotUpdateBody(d, f)?.hostMachineIds).toBeUndefined();
    expect(dotUpdateBody(d, { ...f, hostMachineIds: ["mch_1", "mch_2"] })?.hostMachineIds).toEqual(["mch_1", "mch_2"]);
    const chief = dot({ role: "chief", hostMachineIds: [] });
    expect(dotUpdateBody(chief, { ...formFromDot(chief), hostMachineIds: ["mch_1"] })?.hostMachineIds).toBeUndefined();
    expect(EMPTY_DOT_FORM.hostMachineIds).toEqual([]);
  });
});

describe("外部智能体按机器（8.1、13.2）", () => {
  it("本机一组在前，每台服务器一组（没有条目的也列）；不认识的机器按编号排后面", () => {
    const groups = runtimeGroups([runtime(), remoteCodex, runtime({ id: "rt:x", machineId: "mch_x" })], [mv("mch_1", "gpu1"), mv("mch_2", "gpu2")]);
    expect(groups.map((g) => [g.machineId, g.title, g.items.length])).toEqual([
      [null, "本机", 1],
      ["mch_1", "服务器 gpu1", 1],
      ["mch_2", "服务器 gpu2", 0],
      ["mch_x", "服务器 mch_x", 1],
    ]);
    expect(runtimesOnMachine([runtime(), remoteCodex], null)).toHaveLength(1);
  });
  it("远端条目：不装、不要密钥、Codex 没有默认模型一行、不做 Dot 工具核对", () => {
    expect(isRemoteRuntime(remoteCodex)).toBe(true);
    expect(isRemoteRuntime(runtime())).toBe(false);
    const notInstalled = { ...remoteClaude, status: { ...remoteClaude.status, state: "not_installed" as const } };
    expect(headerAction(notInstalled)).not.toBe("install");
    expect(needsSecret(remoteClaude)).toBe(false);
    expect(showModelRow(remoteCodex)).toBe(false);
    expect(showDotToolCheck(remoteCodex)).toBe(false);
  });
  it("remote 三项整段替换；路径空的合格，填了要绝对路径", () => {
    expect(remoteOf({ kind: "claude", remote: null })).toEqual({ executable: null, configDir: null, readUserSettings: false });
    expect(remotePatch(remoteClaude, { configDir: "/srv/.claude" })).toEqual({ remote: { executable: null, configDir: "/srv/.claude", readUserSettings: false } });
    expect(remotePathProblem("")).toBeNull();
    expect(remotePathProblem("bin/codex")).toBeTruthy();
  });
  it("渲染：按机器分组，远端卡片不能删、没有模型接口；默认条目只列本机的", () => {
    const html = ssr((qc) => {
      qc.setQueryData(qk.runtimes(), { items: [runtime(), remoteCodex, remoteClaude], nextCursor: null });
      qc.setQueryData(qk.machines(), { items: [mv("mch_1", "gpu1", "offline")], nextCursor: null });
    })(createElement(RuntimesSettings));
    expect(html).toContain("服务器 gpu1");
    expect(html).toContain("Codex@gpu1");
    expect(html).toContain("#/settings/machines/mch_1");
    expect(html).toContain("连不上时用不了这台服务器上的条目");
    const select = html.slice(html.indexOf('aria-label="默认外部智能体"'));
    expect(select.slice(0, select.indexOf("</select>"))).not.toContain("Codex@gpu1");
  });
});

describe("电脑任务的环境连不上（13.2）", () => {
  it("写明哪台服务器", () => {
    expect(hostEnvironmentUnreachableText("gpu1")).toContain("gpu1");
  });
});

describe("派活卡：服务器、没沙箱的风险（11.2 末、8.3）", () => {
  it("服务器名从 data 的 machineName、machineId 来，都没有看工作区", () => {
    expect(spawnMachineName({ machineName: "gpu1" }, null, new Map())).toBe("gpu1");
    expect(spawnMachineName({ machineId: "mch_1" }, null, NAMES)).toBe("gpu1");
    expect(spawnMachineName({}, "mch_1", NAMES)).toBe("gpu1");
    expect(spawnMachineName({}, null, NAMES)).toBeNull();
    expect(spawnMachineLine("gpu1", true)).toBe("这个电脑任务会在服务器 gpu1 上以你的账号运行");
  });
  it("风险另起一行写，要做的事去掉正文前面的风险", () => {
    expect(noSandboxRiskOf({ noSandboxRisk: "能读写你的全部文件" })).toBe("能读写你的全部文件");
    expect(noSandboxRiskOf({})).toBeNull();
    expect(bodyWithoutRisk("【风险】能读写你的全部文件\n\n跑训练", "能读写你的全部文件")).toBe("跑训练");
    expect(bodyWithoutRisk("跑训练", null)).toBe("跑训练");
  });
  it("渲染：没沙箱的写风险，不再写完全访问的通用说明；写在哪台服务器上", () => {
    const r = request({
      kind: "spawn_approval",
      title: "派活",
      body: "【风险】服务器 gpu1 上没有沙箱\n\n跑训练",
      data: { preset: "full_access", executionKind: "workspace", workspaceId: "ws_1", machineId: "mch_1", noSandboxRisk: "服务器 gpu1 上没有沙箱" },
    });
    const html = ssr((qc) => {
      qc.setQueryData(qk.machines(), { items: [mv("mch_1", "gpu1")], nextCursor: null });
      qc.setQueryData(qk.workspaces(), { items: [workspace({ id: "ws_1", machineId: "mch_1" })], nextCursor: null });
    })(createElement(RequestCard, { request: r }));
    expect(html).toContain("没有沙箱：");
    expect(html).toContain("服务器 gpu1 上没有沙箱");
    expect(html).toContain("这个 Agent 会在服务器 gpu1 上以你的账号运行");
    expect(html).not.toContain("完全访问：");
    expect(html).not.toContain("【风险】");
    expect(html).toContain("跑训练");
  });
});
