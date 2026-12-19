// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-B，D-356～D-363）：条目注册、配置校验、派活批准、计费、工具批准守卫、电脑任务门控与远端拒绝。
import {
  BUILTIN_RUNTIME_ID,
  MachineFacts,
  builtinCapabilities,
  effectiveNetwork,
  enforcement,
  needsSpawnApproval,
  runtimeKindLabel,
  supportedLevels,
  type CommandBodyInput,
} from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { agentMetered } from "../src/cost.ts";
import { ensureBuiltin, probeResult, putSecret, setupToolset } from "./m4-a-helpers.ts";
import { boot, setup } from "./regress/helpers.ts";

describe("内置轻量助手 P0-B 契约与核心规则", () => {
  it("电脑任务预览仅接受已探测的本机沙箱及明确支持的档位", () => {
    const { s } = setup();
    ensureBuiltin(s);
    s.run("user", { type: "runtime.update", payload: {
      runtimeId: BUILTIN_RUNTIME_ID, enabled: true,
      builtin: { model: { provider: "faux", modelId: "faux-1" } },
    } });
    const caps = builtinCapabilities();
    const sandbox = { mode: "bwrap", available: true, reason: null };
    const create = (preset: "ask" | "full_access", network = false) => s.try("user", {
      type: "agent.create", payload: { target: { kind: "host" }, title: "整理电脑任务说明", brief: "只写受管目录", preset, network, runtimeId: BUILTIN_RUNTIME_ID },
    });
    probeResult(s, BUILTIN_RUNTIME_ID, { capabilities: caps, sandbox });
    expect(create("ask")).toMatchObject({ ok: false, message: expect.stringContaining("预览尚未开启") });
    const optIn = { ...caps, execution: { hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: true } };
    probeResult(s, BUILTIN_RUNTIME_ID, { capabilities: optIn, sandbox: { ...sandbox, available: false } });
    expect(create("ask")).toMatchObject({ ok: false, message: expect.stringContaining("通过探测") });
    probeResult(s, BUILTIN_RUNTIME_ID, { capabilities: caps, sandbox: { ...sandbox, mode: "windows_mxc" } });
    expect(create("ask")).toMatchObject({ ok: false, message: expect.stringContaining("预览尚未开启") });
    probeResult(s, BUILTIN_RUNTIME_ID, { capabilities: optIn, sandbox: { ...sandbox, mode: "windows_mxc" } });
    expect(create("full_access")).toMatchObject({ ok: false, message: expect.stringContaining("不支持完全访问") });
    expect(create("ask", true)).toMatchObject({ ok: false, message: expect.stringContaining("仅支持离线") });
    const task = create("ask");
    expect(task).toMatchObject({ ok: true });
    const { agentId } = (task as { result: { agentId: string } }).result;
    expect(s.get("agents", agentId)).toMatchObject({ executionKind: "host", workspaceId: null, machineId: null,
      preset: "ask", effectiveNetwork: false, hostEnvironment: { generation: 1, state: "preparing" },
    });
    expect(s.pending("agent.start")).toHaveLength(0);
    expect(s.one("agent.environment.prepare").body.payload).toMatchObject({ agentId, environmentGeneration: 1 });
  });

  it("Windows MXC 在派活前拒绝联网请求并返回原因", () => {
    const { s, rootWs: workspaceId } = setup();
    ensureBuiltin(s);
    s.run("user", { type: "runtime.update", payload: {
      runtimeId: BUILTIN_RUNTIME_ID, enabled: true,
      builtin: { model: { provider: "faux", modelId: "faux-1", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null }, maxModelRequests: 10, maxDurationMin: 10 },
    } });
    probeResult(s, BUILTIN_RUNTIME_ID, { state: "ready", capabilities: builtinCapabilities(), sandbox: { mode: "windows_mxc", available: true, reason: null } });
    const outcome = s.try("user", { type: "agent.create", payload: { workspaceId, title: "offline limit", brief: "fixture", preset: "workspace_write", network: true, runtimeId: BUILTIN_RUNTIME_ID } });
    expect(outcome).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("仅支持离线") });
    expect(s.state.find("agents", {})).toHaveLength(0);
  });

  it("levels.ts：D-358/D-360 有沙箱与无沙箱下的档位约束和派活批准", () => {
    const base = { id: BUILTIN_RUNTIME_ID, kind: "builtin" as const, launch: null };
    expect(runtimeKindLabel(base)).toBe("轻量助手");
    expect(supportedLevels(base)).toEqual(["read_only", "ask", "workspace_write", "full_access"]);

    // 未探测 / 无沙箱：所有档位 effectiveNetwork=true 且均需要派活批准
    for (const level of ["read_only", "ask", "workspace_write", "full_access"] as const) {
      expect(effectiveNetwork(base, level, false)).toBe(true);
      expect(needsSpawnApproval(base, level, false)).toBe(true);
    }
    expect(enforcement(base, "workspace_write", false)).toEqual({ writes: "rules", network: "open", denyRead: "partial" });

    // 探测通过 bwrap 沙箱：离线只读/每步审批/工作区可写不用批；联网或完全访问要批
    const sandboxed = { ...base, status: { sandbox: { mode: "bwrap" as const, available: true, reason: null } } };
    for (const level of ["read_only", "ask", "workspace_write"] as const) {
      expect(effectiveNetwork(sandboxed, level, false)).toBe(false);
      expect(needsSpawnApproval(sandboxed, level, false)).toBe(false);
      expect(effectiveNetwork(sandboxed, level, true)).toBe(true);
      expect(needsSpawnApproval(sandboxed, level, true)).toBe(true);
    }
    expect(enforcement(sandboxed, "workspace_write", false)).toEqual({ writes: "os", network: "blocked", denyRead: "yes" });
    expect(needsSpawnApproval(sandboxed, "full_access", false)).toBe(true);
  });

  it("runtime.ensure_builtin 补齐 rt:builtin，校验配置、禁止删除/安装/当大脑，并联动密钥与计费", () => {
    const { s } = setup();
    ensureBuiltin(s);
    const rt = s.get("agentRuntimes", BUILTIN_RUNTIME_ID);
    expect(rt).toMatchObject({
      id: BUILTIN_RUNTIME_ID,
      kind: "builtin",
      name: "轻量助手",
      source: "builtin",
      enabled: false,
      accountId: "acc:builtin",
      builtin: { model: null, maxModelRequests: 60, maxDurationMin: 30 },
      machineId: null,
    });

    // 不能删、不能装、没选模型不能启用
    expect(s.try("user", { type: "runtime.delete", payload: { runtimeId: BUILTIN_RUNTIME_ID } }).ok).toBe(false);
    expect(s.try("user", { type: "runtime.install", payload: { runtimeId: BUILTIN_RUNTIME_ID, confirmNoChecksum: false } }).ok).toBe(false);
    expect(s.try("user", { type: "runtime.update", payload: { runtimeId: BUILTIN_RUNTIME_ID, enabled: true } }).ok).toBe(false);

    // 配置模型与密钥后可启用，并排检测
    putSecret(s, "openai_key");
    const upd = s.run("user", {
      type: "runtime.update",
      payload: {
        runtimeId: BUILTIN_RUNTIME_ID,
        enabled: true,
        builtin: {
          model: { provider: "openai", modelId: "gpt-4o-mini", reasoning: null, baseUrl: null, apiKeySecret: "openai_key", contextWindow: null },
          maxModelRequests: 45,
          maxDurationMin: 20,
        },
      },
    } as CommandBodyInput);
    expect((upd.result as { probing: boolean }).probing).toBe(true);
    expect(s.get("agentRuntimes", BUILTIN_RUNTIME_ID).builtin?.maxModelRequests).toBe(45);

    // 不能给 builtin 填 launch / modelApi / claude
    expect(
      s.try("user", {
        type: "runtime.update",
        payload: { runtimeId: BUILTIN_RUNTIME_ID, launch: { command: "echo", args: [], env: {}, secretEnv: {}, levels: {} } },
      } as CommandBodyInput).ok,
    ).toBe(false);

    // 探测结果：支持携带 sandbox 状态
    probeResult(s, BUILTIN_RUNTIME_ID, {
      state: "ready",
      models: ["gpt-4o-mini"],
      capabilities: builtinCapabilities(),
      sandbox: { mode: "none", available: false, reason: "Windows 无系统沙箱" },
    });
    expect(s.get("agentRuntimes", BUILTIN_RUNTIME_ID).status.sandbox).toEqual({
      mode: "none",
      available: false,
      reason: "Windows 无系统沙箱",
    });

    // builtin 从第 0 轮起算作有计量（D-357）
    expect(agentMetered(s.state, { id: "ag_any", runtimeId: BUILTIN_RUNTIME_ID }, s.now)).toBe(true);
  });

  it("派发接线：电脑任务本机验收前保持关闭；工作区可派发且无沙箱要求派活批准；服务器项目按拒绝不回落本机", () => {
    const { s, dotId, rootWs: wsId } = setupToolset(4);
    ensureBuiltin(s);
    putSecret(s, "openai_key");
    s.run("user", {
      type: "runtime.update",
      payload: {
        runtimeId: BUILTIN_RUNTIME_ID,
        enabled: true,
        builtin: {
          model: { provider: "openai", modelId: "gpt-4o-mini", reasoning: null, baseUrl: null, apiKeySecret: "openai_key", contextWindow: null },
          maxModelRequests: 60,
          maxDurationMin: 30,
        },
      },
    } as CommandBodyInput);
    probeResult(s, BUILTIN_RUNTIME_ID, {
      state: "ready",
      models: ["gpt-4o-mini"],
      capabilities: builtinCapabilities(),
      sandbox: { mode: "none", available: false, reason: "Windows 无系统沙箱" },
    });

    // 1. 电脑任务在本机验收前关闭（BUILTIN_CAPABILITIES.execution.host* === false）
    const hostAttempt = s.try("user", {
      type: "agent.create",
      payload: {
        target: { kind: "host" },
        title: "本机电脑任务测试",
        brief: "检查环境",
        preset: "read_only",
        network: false,
        runtimeId: BUILTIN_RUNTIME_ID,
      },
    });
    expect(hostAttempt.ok).toBe(false);

    // 2. 工作区派发（无沙箱）：进入 queued 等待派活批准（D-360），且 stateDir 已分配
    const wo = s.run("dot", {
      type: "work_order.open",
      payload: { dotId, title: "整理文档", description: "整理 README" },
    });
    const woId = (wo.result as { workOrderId: string }).workOrderId;
    const spawned = s.run("dot", {
      type: "agent.spawn",
      payload: {
        dotId,
        workOrderId: woId,
        workspaceId: wsId,
        title: "轻量助手小活",
        brief: "改几行文档",
        preset: "workspace_write",
        network: false,
        runtimeName: "轻量助手",
        dedupeKey: "dk_builtin_1",
      },
    });
    const agId = (spawned.result as { agentId: string }).agentId;
    const ag = s.get("agents", agId);
    expect(ag.driver).toBe("builtin");
    expect(ag.runtimeId).toBe(BUILTIN_RUNTIME_ID);
    expect(ag.effectiveNetwork).toBe(true);
    expect(ag.queuedReason).toBe("spawn_approval");
    expect(ag.stateDir).toBeTruthy();

    // 3. 远端项目显式指定轻量助手被拒绝，绝不回落本机（D-362）
    const mch = s.run("user", {
      type: "machine.create",
      payload: { name: "srv1", sshAlias: "srv1", port: null, singleUserAck: true, settings: {} },
    } as CommandBodyInput);
    const machineId = (mch.result as { machineId: string }).machineId;
    s.run("runtime", {
      type: "machine.link",
      payload: {
        machineId,
        state: "ready",
        observedIdentity: { machineIdHash: "a".repeat(64), uid: 1000 },
      },
    });
    s.run("runtime", {
      type: "machine.facts",
      payload: {
        machineId,
        facts: MachineFacts.parse({
          probedAt: s.now,
          os: "linux",
          arch: "x64",
          libc: "glibc",
          distro: { id: "ubuntu", idLike: [], prettyName: null },
          uid: 1000,
          home: "/home/alice",
          shell: "/bin/bash",
          bootId: "b".repeat(32),
          machineIdHash: "a".repeat(64),
          programs: { node: null, npm: null, git: { path: "/usr/bin/git", version: "2.43.0" }, codex: null, claude: null, bwrap: null },
          codexHome: null,
          claudeSdk: null,
          systemdUser: true,
          cgroupV2: true,
          isolation: null,
          sandbox: null,
          diskFreeBytes: null,
          env: { HOME: "/home/alice", names: [] },
          proxy: { https: null, http: null, all: null, noProxySet: false },
        }),
      },
    });
    const rPrj = s.run("user", {
      type: "project.create",
      payload: { rootPath: "/srv/demo", name: "remote-demo", machineId, isGitRepo: true },
    } as CommandBodyInput);
    const rPrjId = (rPrj.result as { projectId: string }).projectId;
    const rWs = s.state.find("workspaces", { projectId: rPrjId })[0]!;
    const remoteAttempt = s.try("user", {
      type: "agent.create",
      payload: {
        workspaceId: rWs.id,
        title: "远端轻量助手",
        brief: "不应允许",
        preset: "workspace_write",
        network: false,
        runtimeId: BUILTIN_RUNTIME_ID,
      },
    });
    expect(remoteAttempt.ok).toBe(false);
  });

  it("request.respond：轻量助手无系统沙箱时拒绝本会话都允许，允许单次批准与拒绝", () => {
    const { s, rootWs: wsId } = setup();
    ensureBuiltin(s);
    putSecret(s, "openai_key");
    s.run("user", {
      type: "runtime.update",
      payload: {
        runtimeId: BUILTIN_RUNTIME_ID,
        enabled: true,
        builtin: {
          model: { provider: "openai", modelId: "gpt-4o-mini", reasoning: null, baseUrl: null, apiKeySecret: "openai_key", contextWindow: null },
          maxModelRequests: 60,
          maxDurationMin: 30,
        },
      },
    } as CommandBodyInput);
    probeResult(s, BUILTIN_RUNTIME_ID, {
      state: "ready",
      models: ["gpt-4o-mini"],
      capabilities: builtinCapabilities(),
      sandbox: { mode: "none", available: false, reason: "Windows 无系统沙箱" },
    });

    const created = s.run("user", {
      type: "agent.create",
      payload: {
        workspaceId: wsId,
        title: "轻量助手审批测试",
        brief: "跑命令",
        preset: "workspace_write",
        network: false,
        runtimeId: BUILTIN_RUNTIME_ID,
      },
    } as CommandBodyInput);
    const agentId = (created.result as { agentId: string }).agentId;
    // 模拟已加载会话并收到平台生成的无沙箱命令审批请求
    const ag = boot(s, agentId);
    s.ingest(agentId, {
      type: "request.updated",
      turnId: ag.currentTurnId,
      request: {
        id: "req_bt_1",
        kind: "agent_approval",
        status: "pending",
        title: "允许执行命令：echo hi",
        body: "无系统沙箱",
        hasFullText: true,
        isBlocking: true,
        itemNativeId: null,
        grantsNetwork: false,
        options: [
          { id: "allow_once", label: "允许这一次" },
          { id: "allow_session", label: "本会话都允许" },
          { id: "deny", label: "拒绝" },
        ],
        nativeMethod: "builtin/tool_approval",
        nativeParams: {
          sandboxed: false,
          options: [
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "allow_session", kind: "allow_always" },
            { optionId: "deny", kind: "reject_once" },
          ],
        },
      },
    });

    // 无系统沙箱禁止 allow_session（D-358）
    const bad = s.try("user", {
      type: "request.respond",
      payload: { requestId: "req_bt_1", by: "user", optionId: "allow_session" },
    });
    expect(bad.ok).toBe(false);

    // 允许 allow_once
    const ok = s.run("user", {
      type: "request.respond",
      payload: { requestId: "req_bt_1", by: "user", optionId: "allow_once" },
    });
    expect(ok.ok).toBe(true);
  });
});
