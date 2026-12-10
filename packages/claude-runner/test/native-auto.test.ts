// SPDX-License-Identifier: MIT
// 原生 auto 协议与前置硬限制：只用假 SDK，不启动 CLI、不调用模型。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { nativeAutoDenial, type NativeAutoPathAccess } from "../src/native-auto.ts";
import { buildQueryOptions } from "../src/options.ts";
import type { PermissionContext } from "../src/permissions.ts";
import type { RunnerAgentEvent, SessionOpenParams } from "../src/protocol.ts";
import type { SdkInitializeResponse } from "../src/sdk-types.ts";
import { RunnerSession } from "../src/session.ts";
import { FakeSdk, ManualTimers, tick, fakeAutoInit } from "./helpers.ts";
import { openParams } from "./replay.ts";

const signal = (): AbortSignal => new AbortController().signal;
const hooks = { preToolUse: async () => ({}), permissionDenied: async () => ({}) };
const directoryEntry = { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
const fakePaths: NativeAutoPathAccess = { lstat: () => directoryEntry };

function policy(tool: string, input: Record<string, unknown>, over: Partial<SessionOpenParams> = {}, realpath = (p: string) => p, access = fakePaths): string | null {
  const p = openParams({ nativeAutoReview: true, preset: "workspace_write", ...over });
  const ctx: PermissionContext = { agentId: p.agentId, generation: p.generation, cwd: p.cwd, preset: p.preset, denyRead: p.denyRead, tmpDir: p.tmpDir, stateDir: p.stateDir, realpath };
  return nativeAutoDenial(p, ctx, tool, input, access);
}

function fixture(mode: string | null = "auto", over: Partial<SessionOpenParams> = {}, initResponse: Partial<SdkInitializeResponse> = {}) {
  const sdk = new FakeSdk();
  sdk.onQuery = (q) => {
    q.initResponse = initResponse;
    q.onPush = (m) => {
      if (m.shouldQuery !== false || mode === null) return;
      q.emit(fakeAutoInit(q, mode));
      q.emit({ type: "result", subtype: "success", is_error: false, num_turns: 0, user_message_uuids: [m.uuid] });
    };
  };
  const events: RunnerAgentEvent[] = [];
  const exits: number[] = [];
  const timers = new ManualTimers();
  const session = new RunnerSession({ sdk, executablePath: null, isRoot: false, realpath: (p) => p, timers, uuid: () => "probe-auto", sink: { event: (e) => events.push(e), output: () => {}, log: () => {} }, exit: (code) => exits.push(code) });
  const opening = session.open(openParams({ nativeAutoReview: true, preset: "workspace_write", ...over }));
  return { sdk, session, events, exits, timers, opening };
}

const requests = (events: RunnerAgentEvent[]) => events.flatMap((e) => e.type === "request.updated" ? [e.request] : []);

describe("Claude 原生 auto", () => {
  it("所有档位都显式使用 auto，必须挂平台硬检查，不开启 bypass、不读取用户钩子或 Skill", () => {
    for (const preset of ["ask", "read_only", "workspace_write", "full_access"] as const) {
      const o = buildQueryOptions(openParams({ nativeAutoReview: true, preset }), { executablePath: null, isRoot: false, canUseTool: async () => ({ behavior: "deny", message: "no" }), localSearchServer: { type: "sdk", name: "opendots_local_search", instance: { close: async () => {} } }, ...hooks });
      expect(o.permissionMode).toBe("auto");
      expect(o.allowDangerouslySkipPermissions).toBeUndefined();
      expect(o.hooks?.PreToolUse).toEqual([{ hooks: [hooks.preToolUse], timeout: 10, onFailure: "block" }]);
      expect(o.hooks?.PermissionDenied).toEqual([{ hooks: [hooks.permissionDenied], timeout: 10, onFailure: "block" }]);
      expect(o.skills).toEqual([]);
      expect(o.disallowedTools).toEqual(expect.arrayContaining(["Task", "Agent", "Skill"]));
      expect(o.settingSources).toEqual([]);
      expect(o.env.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe("1");
    }
    expect(() => buildQueryOptions(openParams({ nativeAutoReview: true }), { executablePath: null, isRoot: false, canUseTool: async () => ({ behavior: "allow" }) })).toThrow("硬检查");
  });

  it("联网时同样要求权限 hook 失败即阻止，不依赖离线 MCP 搜索配置", () => {
    const o = buildQueryOptions(openParams({ nativeAutoReview: true, network: true, preset: "full_access" }), {
      executablePath: null, isRoot: false, canUseTool: async () => ({ behavior: "deny", message: "no" }), ...hooks,
    });
    expect(o.hooks?.PreToolUse).toEqual([{ hooks: [hooks.preToolUse], timeout: 10, onFailure: "block" }]);
    expect(o.hooks?.PermissionDenied).toEqual([{ hooks: [hooks.permissionDenied], timeout: 10, onFailure: "block" }]);
    expect(o.permissionMode).toBe("auto");
    expect(o.allowDangerouslySkipPermissions).toBeUndefined();
    expect(o.allowedTools).toEqual(["mcp__opendots__submit_report"]);
  });

  it("文件写入受工作目录、真实路径、禁读列表和只读上限限制", () => {
    expect(policy("Write", { file_path: "/work/src/new.ts" })).toBeNull();
    expect(policy("Edit", { file_path: "/data/tmp/agt_1/new.ts" })).toBeNull();
    expect(policy("Edit", { file_path: "/other/new.ts" })).toContain("工作目录");
    expect(policy("Write", { file_path: "/work/new.ts" }, { preset: "read_only" })).toContain("只读");
    expect(policy("Write", {})).toContain("无法验证");
    const link = path.resolve("/work/linked"), denied = path.resolve("/data");
    const resolve = (p: string) => p.startsWith(link) ? denied + p.slice(link.length) : p;
    expect(policy("Write", { file_path: "/work/linked/key" }, {}, resolve)).toContain("拒绝读取");
    expect(policy("Read", { file_path: "/data/db.sqlite" }, { preset: "full_access" })).toContain("拒绝读取");
    expect(policy("Read", { file_path: "/etc/hosts" })).toBeNull();
    expect(policy("Grep", {}, { network: true, denyRead: ["/work/secrets"] })).toContain("搜索范围");
    if (process.platform === "win32") expect(policy("Read", { file_path: "C:\\DATA\\key" }, { denyRead: ["c:\\data"] })).toContain("拒绝读取");
    for (const file of ["\\\\host\\share\\secret", "//host/share/secret", "\\\\?\\UNC\\host\\share\\secret", "\\Device\\Mup\\host\\share\\secret", "\\??\\UNC\\host\\share\\secret"]) {
      for (const [tool, key] of [["Read", "file_path"], ["Write", "file_path"], ["NotebookEdit", "notebook_path"], ["Grep", "path"]] as const) {
        expect(policy(tool, { [key]: file }, {}, () => { throw new Error("拒绝前不能解析远端路径"); })).toContain("UNC");
      }
    }
  });

  it("私有目录仅豁免祖先禁读，显式禁读自身或内部仍阻止原生文件工具", () => {
    const ancestor = path.resolve("/data/agents");
    const own = path.join(ancestor, "current");
    const secret = path.join(own, "secret");
    for (const directoryKey of ["tmpDir", "stateDir"] as const) {
      const over = { preset: "full_access" as const, [directoryKey]: own, denyRead: [ancestor, secret] };
      for (const tool of ["Read", "Write", "Edit"]) {
        expect(policy(tool, { file_path: path.join(own, "allowed.txt") }, over)).toBeNull();
        expect(policy(tool, { file_path: path.join(secret, "key.txt") }, over)).toContain("拒绝读取");
        expect(policy(tool, { file_path: path.join(own, "key.txt") }, { ...over, denyRead: [own] })).toContain("拒绝读取");
      }
    }
  });

  it("断网逐级检查链接本身和父目录，拒绝后不访问目标或调用 realpath", () => {
    const link = path.resolve("/work/linked");
    for (const file of [link, path.join(link, "secret.txt")]) {
      for (const [tool, key] of [["Read", "file_path"], ["Write", "file_path"], ["Edit", "file_path"], ["NotebookEdit", "notebook_path"]] as const) {
        const lstat = vi.fn((candidate: string) => {
          if (candidate === link) return { ...directoryEntry, isSymbolicLink: () => true };
          if (candidate.startsWith(link + path.sep)) throw new Error("不能访问链接的子路径");
          return directoryEntry;
        });
        const realpath = vi.fn(() => { throw new Error("拒绝链接前不能解析网络目标"); });
        expect(policy(tool, { [key]: file }, {}, realpath, { lstat })).toContain("符号链接或 junction");
        expect(realpath).not.toHaveBeenCalled();
        expect(lstat.mock.calls.at(-1)?.[0]).toBe(link);
      }
    }
  });

  it("断网核对最终真实路径，元数据和解析失败不会回退为词法路径", () => {
    const realpath = vi.fn(() => "\\\\fileserver\\share\\secret.txt");
    expect(policy("Read", { file_path: "/work/plain.txt" }, {}, realpath)).toContain("UNC");
    expect(realpath).toHaveBeenCalledTimes(1);
    expect(policy("Write", { file_path: "/work/new.txt" }, {}, () => { throw new Error("EACCES"); })).toContain("无法安全确认");
    const noResolve = vi.fn((file: string) => file);
    expect(policy("Read", { file_path: "/work/plain.txt" }, {}, noResolve, { lstat: () => { throw new Error("EACCES"); } })).toContain("无法安全确认");
    expect(noResolve).not.toHaveBeenCalled();
    for (const file of ["\\\\host\\share\\secret", "\\\\?\\C:\\work\\file", "\\Device\\Mup\\host\\share\\secret", "\\??\\UNC\\host\\share\\secret"]) {
      const lstat = vi.fn(() => { throw new Error("不能查询远端路径元数据"); });
      expect(policy("Read", { file_path: file }, {}, noResolve, { lstat })).toContain("UNC");
      expect(lstat).not.toHaveBeenCalled();
    }
  });

  it("断网不先消掉 link/../ 的原始路径分量，拒绝前不接触路径", () => {
    for (const file of ["linked/../plain.txt", "/work/linked/../plain.txt", "linked\\..\\plain.txt"]) {
      for (const tool of ["Read", "Write"]) {
        const lstat = vi.fn(() => { throw new Error("拒绝前不能查询路径"); });
        const realpath = vi.fn(() => { throw new Error("拒绝前不能解析路径"); });
        expect(policy(tool, { file_path: file }, {}, realpath, { lstat })).toContain("父目录跳转");
        expect(lstat).not.toHaveBeenCalled();
        expect(realpath).not.toHaveBeenCalled();
      }
    }
    for (const over of [{ cwd: "/work/linked/.." }, { tmpDir: "/data/linked/.." }, { stateDir: "/data/linked/.." }, { denyRead: ["/data/linked/.."] }]) {
      const lstat = vi.fn(() => { throw new Error("上下文路径未核实前不能查询路径"); });
      expect(policy("Read", { file_path: "/work/plain.txt" }, over, (file) => file, { lstat })).toContain("父目录跳转");
      expect(lstat).not.toHaveBeenCalled();
    }
    expect(policy("Read", { file_path: "/work/linked/../plain.txt" }, { network: true })).toBeNull();
    expect(policy("Write", { file_path: "/work/linked/../plain.txt" }, { network: true })).toBeNull();
  });

  it("断网保留真实本地读写及不存在的写目标，并保留禁读和工作目录上限", () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-auto-")));
    try {
      const cwd = path.join(root, "work");
      const denied = path.join(cwd, "private");
      fs.mkdirSync(denied, { recursive: true });
      const file = path.join(cwd, "plain.txt");
      fs.writeFileSync(file, "local");
      const over = { cwd, denyRead: [denied], tmpDir: null, stateDir: null };
      const access: NativeAutoPathAccess = { lstat: (candidate) => fs.lstatSync(candidate, { throwIfNoEntry: false }) };
      const local = (tool: string, input: Record<string, unknown>) => policy(tool, input, over, fs.realpathSync.native, access);
      expect(local("Read", { file_path: file })).toBeNull();
      expect(local("Write", { file_path: file })).toBeNull();
      expect(local("Edit", { file_path: file })).toBeNull();
      expect(local("Write", { file_path: path.join(cwd, "new", "nested", "file.txt") })).toBeNull();
      expect(local("Read", { file_path: path.join(denied, "secret.txt") })).toContain("拒绝读取");
      expect(local("Write", { file_path: path.join(root, "outside.txt") })).toContain("工作目录");
      const target = path.join(root, "local-target");
      fs.mkdirSync(target);
      const link = path.join(cwd, "linked");
      fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
      expect(local("Read", { file_path: path.join(link, "file.txt") })).toContain("符号链接或 junction");
      expect(local("Write", { file_path: path.join(link, "new.txt") })).toContain("符号链接或 junction");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("断网禁止原生递归实现，受控 MCP 负责实际搜索；联网模式保持原行为", () => {
    for (const tool of ["Glob", "Grep", "LS"]) {
      const lstat = vi.fn(() => { throw new Error("不应开始递归检查"); });
      expect(policy(tool, { path: "/work" }, {}, (file) => file, { lstat })).toContain("递归搜索");
      expect(lstat).not.toHaveBeenCalled();
      expect(policy(tool, { path: "/work" }, { network: true })).toBeNull();
      expect(policy(tool, { path: "/work" }, { network: true, denyRead: ["/work/private"] })).toContain("搜索范围");
    }
  });

  it("受限命令、联网、多智能体、未知工具不能借 auto 或会话规则放行", () => {
    for (const tool of ["Bash", "PowerShell"]) {
      expect(policy(tool, { command: "cat /data/db.sqlite" })).toContain("命令沙箱");
      expect(policy(tool, { command: "curl https://example.test" }, { preset: "full_access", network: false })).toContain("命令沙箱");
      expect(policy(tool, { command: "echo ok" }, { preset: "full_access", network: true })).toBeNull();
    }
    for (const tool of ["Task", "Agent", "Skill", "Monitor", "EnterWorktree", "SubagentHandback", "unknown", "mcp__other__execute"]) expect(policy(tool, {})).not.toBeNull();
    expect(policy("WebFetch", { url: "https://example.test" })).toContain("未获准联网");
    expect(policy("WebSearch", {}, { network: true })).toBeNull();
    expect(policy("mcp__opendots__submit_report", {})).toBeNull();
  });

  it("先用不发模型请求的消息核对实际 auto，再开放工具；硬拒绝直接形成已解决审计", async () => {
    const f = fixture();
    await f.opening;
    expect(f.sdk.last.pushed).toHaveLength(1);
    expect(f.sdk.last.pushed[0]?.shouldQuery).toBe(false);
    expect(f.events.some((e) => e.type === "turn.terminal" || e.type === "usage.updated")).toBe(false);
    f.session.turnStart({ turnId: "turn-1", uuid: "message-1", text: "写代码" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    expect(await pre({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/work/new.ts" }, tool_use_id: "ok" }, "ok", { signal: signal() })).toEqual({});
    const denied = await pre({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "cat /data/db.sqlite" }, tool_use_id: "blocked" }, "blocked", { signal: signal() });
    expect(denied.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("命令沙箱") });
    expect(requests(f.events)).toEqual([expect.objectContaining({ status: "resolved", nativeReview: { source: "platform", decision: "deny", reason: expect.stringContaining("命令沙箱") } })]);
    expect(f.events).toContainEqual(expect.objectContaining({ type: "request.updated", turnId: "turn-1" }));
    await f.session.close();
  });

  it.each(["hooks_applied", "hook_on_failure_supported", "mcp_servers_applied"].flatMap((field) =>
    [undefined, false, "true"].flatMap((value) => [false, true].map((network) => ({ field, value, network }))),
  ))("$field=$value，network=$network：能力未明确确认前不发送静默探针、不开放工具", async ({ field, value, network }) => {
    const f = fixture("auto", { network }, { [field]: value } as Partial<SdkInitializeResponse>);
    await expect(f.opening).rejects.toThrow(field);
    expect(f.sdk.last.pushed).toEqual([]);
    expect(f.sdk.last.closed).toBe(true);
    expect(f.events.some((event) => event.type === "session.updated" && event.status === "ready")).toBe(false);
    expect(requests(f.events)).toEqual([]);
  });

  it.each(["2.1.325", "3.0.0", undefined])("实际初始化 CLI %s 不符合兼容范围时拒绝，不使用探测阶段的版本代替", async (version) => {
    const f = fixture("auto", {}, { claude_code_version: version });
    await expect(f.opening).rejects.toThrow("兼容范围");
    expect(f.sdk.last.pushed).toEqual([]);
    expect(f.sdk.last.closed).toBe(true);
  });

  it("只有进程内搜索 MCP 时不要求外部服务回执，仍逐次核对搜索工具及连接", async () => {
    const f = fixture("auto", { mcpServers: [] }, { mcp_servers_applied: undefined });
    await f.opening;
    expect(f.sdk.last.pushed).toHaveLength(1);
    expect(f.sdk.last.pushed[0]?.shouldQuery).toBe(false);
    expect(f.events.some((event) => event.type === "session.updated" && event.status === "ready")).toBe(true);
    await f.session.close();
  });

  it("恢复会话重新核对能力，不复用上一次成功结果", async () => {
    const first = fixture(); await first.opening; await first.session.close();
    const resumed = fixture("auto", { resume: { nativeThreadId: "existing" } }, { hooks_applied: undefined });
    await expect(resumed.opening).rejects.toThrow("hooks_applied");
    expect(resumed.sdk.last.pushed).toEqual([]);
    expect(resumed.sdk.last.closed).toBe(true);
  });

  it("初始化能力协商不返回时有超时，关闭会话且不发送探针", async () => {
    const sdk = new FakeSdk();
    sdk.onQuery = (q) => { q.initializationResult = () => new Promise(() => {}); };
    const timers = new ManualTimers();
    const session = new RunnerSession({ sdk, executablePath: null, isRoot: false, timers,
      sink: { event: () => {}, output: () => {}, log: () => {} }, exit: () => {} });
    const opening = session.open(openParams({ nativeAutoReview: true, network: true }));
    const failed = expect(opening).rejects.toThrow("关键能力协商超时");
    await tick();
    expect(() => session.turnStart({ turnId: "early", uuid: "early", text: "不能提前发送" })).toThrow("尚未通过原生 auto 能力核对");
    expect(() => session.compact({ instructions: null, reseed: null })).toThrow("尚未通过原生 auto 能力核对");
    expect(sdk.last.pushed).toEqual([]);
    timers.fireAll(); await failed;
    expect(sdk.last.pushed).toEqual([]);
    expect(sdk.last.closed).toBe(true);
  });

  it("能力回执刚抵达时关闭会话，不再发送静默探针或发布 ready", async () => {
    const sdk = new FakeSdk();
    let release: ((response: SdkInitializeResponse) => void) | undefined;
    sdk.onQuery = (q) => { q.initializationResult = () => new Promise((resolve) => { release = resolve; }); };
    const events: RunnerAgentEvent[] = [];
    const session = new RunnerSession({ sdk, executablePath: null, isRoot: false,
      sink: { event: (event) => events.push(event), output: () => {}, log: () => {} }, exit: () => {} });
    const opening = session.open(openParams({ nativeAutoReview: true, network: true }));
    const failed = expect(opening).rejects.toThrow("会话已关闭");
    await tick();
    release!({ models: [], claude_code_version: "2.1.326", hooks_applied: true, hook_on_failure_supported: true, mcp_servers_applied: true });
    await session.close();
    await failed;
    expect(sdk.last.pushed).toEqual([]);
    expect(events.some((event) => event.type === "session.updated" && event.status === "ready")).toBe(false);
  });

  it("静默探针结果刚抵达时关闭会话，异步续体不能重新置为 ready", async () => {
    const f = fixture(null);
    const failed = expect(f.opening).rejects.toThrow("会话已关闭");
    await tick();
    expect(f.sdk.last.pushed).toHaveLength(1);
    f.session.handle(fakeAutoInit(f.sdk.last));
    f.session.handle({ type: "result", subtype: "success", is_error: false, num_turns: 0, user_message_uuids: ["probe-auto"] });
    await f.session.close();
    await failed;
    expect(f.events.some((event) => event.type === "session.updated" && event.status === "ready")).toBe(false);
    expect(() => f.session.turnStart({ turnId: "closed", uuid: "closed", text: "不能开工" })).toThrow("已经关闭");
  });

  it("能力超时后 SDK close 未结束消息流，5 秒收尾后仍返回明确拒绝并退出", async () => {
    const sdk = new FakeSdk();
    sdk.onQuery = (q) => {
      q.initializationResult = () => new Promise(() => {});
      q.close = () => { q.closed = true; };
    };
    const timers = new ManualTimers();
    const events: RunnerAgentEvent[] = [];
    const session = new RunnerSession({ sdk, executablePath: null, isRoot: false, timers,
      sink: { event: (event) => events.push(event), output: () => {}, log: () => {} }, exit: () => {} });
    const opening = session.open(openParams({ nativeAutoReview: true, network: true }));
    const failed = expect(opening).rejects.toMatchObject({ exitAfter: true, message: expect.stringContaining("关键能力协商超时") });
    await tick();
    timers.fireAll();
    await tick();
    expect(sdk.last.closed).toBe(true);
    expect([...timers.pending.values()].map((timer) => timer.ms)).toEqual([5_000]);
    timers.fireAll();
    await failed;
    expect(timers.pending.size).toBe(0);
    expect(sdk.last.pushed).toEqual([]);
    expect(events.some((event) => event.type === "session.updated" && event.status === "ready")).toBe(false);
    sdk.last.end();
    await tick();
  });

  it("保留 classifier 原生理由并去重 hook、通知和权威结果，不转人工、不要求重试", async () => {
    const f = fixture();
    await f.opening;
    f.session.turnStart({ turnId: "turn-1", uuid: "message-1", text: "写代码" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    await pre({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/work/a" }, tool_use_id: "deny-1" }, "deny-1", { signal: signal() });
    await pre({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/work/b" }, tool_use_id: "deny-2" }, "deny-2", { signal: signal() });
    const denied = f.sdk.last.options.hooks!.PermissionDenied![0]!.hooks[0]!;
    expect(await denied({ hook_event_name: "PermissionDenied", tool_name: "Edit", tool_input: { file_path: "/work/a" }, tool_use_id: "deny-1", reason: "[Unwanted Actions]" }, "deny-1", { signal: signal() })).toEqual({ hookSpecificOutput: { hookEventName: "PermissionDenied", retry: false } });
    f.session.handle({ type: "system", subtype: "permission_denied", tool_name: "Edit", tool_use_id: "deny-1", message: "blocked" });
    f.session.handle({ type: "result", subtype: "success", is_error: false, permission_denials: [{ tool_name: "Edit", tool_use_id: "deny-1", tool_input: {} }, { tool_name: "Write", tool_use_id: "deny-2", tool_input: { file_path: "/work/b" } }] });
    expect(requests(f.events)).toHaveLength(2);
    expect(requests(f.events)[0]?.nativeReview).toEqual({ source: "native_claude", decision: "deny", reason: "[Unwanted Actions]" });
    expect(requests(f.events)[1]?.nativeReview?.reason).toContain("SDK 未提供具体拒绝理由");
    expect(requests(f.events).every((r) => r.status === "resolved")).toBe(true);
    await f.session.close();
  });

  it("canUseTool 的自动审核回退直接拒绝，普通 AskUserQuestion 仍可答复", async () => {
    const f = fixture();
    await f.opening;
    f.session.turnStart({ turnId: "turn-1", uuid: "message-1", text: "写代码" });
    const canUse = f.sdk.last.options.canUseTool!;
    expect(await canUse("Write", { file_path: "/work/x" }, { signal: signal(), toolUseID: "fallback" })).toMatchObject({ behavior: "deny", message: expect.stringContaining("未直接批准") });
    const answer = canUse("AskUserQuestion", { questions: [{ question: "选择？", options: [{ label: "A" }, { label: "B" }] }] }, { signal: signal(), toolUseID: "question" });
    const q = requests(f.events).find((r) => r.kind === "agent_question")!;
    expect(q.status).toBe("pending");
    f.session.respond({ requestId: q.id, response: { kind: "decision", optionId: "opt:0" } });
    expect(await answer).toMatchObject({ behavior: "allow", updatedInput: { answers: { "选择？": "A" } } });
    await f.session.close();
  });

  it("中断已发出但 CLI 尚未确认时，工具与普通问题均拒绝且不产生人工请求", async () => {
    const f = fixture();
    await f.opening;
    f.session.turnStart({ turnId: "turn-1", uuid: "message-1", text: "写代码" });
    let stopped!: () => void;
    f.sdk.last.interrupt = vi.fn(() => new Promise<{ still_queued: string[] }>((resolve) => { stopped = () => resolve({ still_queued: [] }); }));
    const stopping = f.session.interrupt({ turnId: "turn-1" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const liveSignal = signal();
    for (const tool of ["Write", "Edit", "AskUserQuestion"]) {
      const id = `stopping-${tool}`;
      expect(await pre({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: { file_path: "/work/a" }, tool_use_id: id }, id, { signal: liveSignal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("正在中断") } });
    }
    expect(await f.sdk.last.options.canUseTool!("AskUserQuestion", { questions: [{ question: "迟到问题？" }] }, { signal: liveSignal, toolUseID: "stopping-question" })).toMatchObject({ behavior: "deny", message: expect.stringContaining("正在中断") });
    expect(liveSignal.aborted).toBe(false);
    expect(requests(f.events).some((r) => r.status === "pending")).toBe(false);
    stopped(); await stopping;
    await f.session.close();
    expect(await pre({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: {}, tool_use_id: "closed" }, "closed", { signal: liveSignal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("关闭") } });
  });

  it("旧工具与未知工具的迟到拒绝、foreign 结果不冒记到下一轮", async () => {
    const f = fixture();
    await f.opening;
    f.session.turnStart({ turnId: "old-turn", uuid: "old-message", text: "旧任务" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    await pre({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/work/a" }, tool_use_id: "old-tool" }, "old-tool", { signal: signal() });
    f.session.handle({ type: "result", subtype: "success", is_error: false, user_message_uuids: ["old-message"] });
    f.session.turnStart({ turnId: "new-turn", uuid: "new-message", text: "新任务" });
    const denied = f.sdk.last.options.hooks!.PermissionDenied![0]!.hooks[0]!;
    await denied({ hook_event_name: "PermissionDenied", tool_name: "Edit", tool_input: {}, tool_use_id: "old-tool", reason: "old rejection" }, "old-tool", { signal: signal() });
    await denied({ hook_event_name: "PermissionDenied", tool_name: "Edit", tool_input: {}, tool_use_id: "unknown-tool", reason: "unknown rejection" }, "unknown-tool", { signal: signal() });
    f.session.handle({ type: "result", subtype: "success", is_error: false, user_message_uuids: ["old-message"], permission_denials: [{ tool_name: "Edit", tool_use_id: "old-unknown-tool", tool_input: {} }] });
    const reused = await pre({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/work/a" }, tool_use_id: "old-tool" }, "old-tool", { signal: signal() });
    expect(reused.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("不属于当前") });
    f.session.handle({ type: "command_lifecycle", command_uuid: "foreign-message", state: "started" });
    f.session.handle({ type: "result", subtype: "success", is_error: false, user_message_uuids: ["foreign-message"], permission_denials: [{ tool_name: "Write", tool_use_id: "foreign-tool", tool_input: {} }] });
    expect(requests(f.events)).toEqual([]);
    await f.session.close();
  });

  it("原生理由按协议限制裁剪，旧轮次 AskUserQuestion 不变成新轮次提问", async () => {
    const f = fixture();
    await f.opening;
    f.session.turnStart({ turnId: "old-turn", uuid: "old-message", text: "旧任务" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    await pre({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/work/a" }, tool_use_id: "long-reason" }, "long-reason", { signal: signal() });
    await pre({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: {}, tool_use_id: "old-question" }, "old-question", { signal: signal() });
    await f.sdk.last.options.hooks!.PermissionDenied![0]!.hooks[0]!({ hook_event_name: "PermissionDenied", tool_name: "Edit", tool_input: {}, tool_use_id: "long-reason", reason: "  " + "拒".repeat(2500) }, "long-reason", { signal: signal() });
    expect(requests(f.events)[0]?.nativeReview?.reason).toHaveLength(2000);
    f.session.handle({ type: "result", subtype: "success", is_error: false, user_message_uuids: ["old-message"] });
    f.session.turnStart({ turnId: "new-turn", uuid: "new-message", text: "新任务" });
    expect(await f.sdk.last.options.canUseTool!("AskUserQuestion", { questions: [{ question: "旧问题？" }] }, { signal: signal(), toolUseID: "old-question" })).toMatchObject({ behavior: "deny", message: expect.stringContaining("不属于当前") });
    expect(requests(f.events)).toHaveLength(1);
    await f.session.close();
  });

  it("auto 不支持或静默降级会关闭会话；核对超时也拒绝启动", async () => {
    const downgraded = fixture("default");
    await expect(downgraded.opening).rejects.toThrow("原生 auto 不可用");
    expect(downgraded.sdk.last.closed).toBe(true);
    expect(downgraded.events.some((e) => e.type === "session.updated" && e.status === "ready")).toBe(false);
    const stalled = fixture(null);
    const failed = expect(stalled.opening).rejects.toThrow("无法确认");
    await tick();
    stalled.timers.fireAll();
    await failed;
    expect(stalled.sdk.last.closed).toBe(true);
  });

  it("恢复或运行中再次 init 降级时停下当前轮次", async () => {
    const f = fixture("auto", { resume: { nativeThreadId: "existing" } });
    await f.opening;
    f.session.turnStart({ turnId: "turn-1", uuid: "message-1", text: "写代码" });
    f.session.handle({ type: "system", subtype: "init", permissionMode: "default" });
    expect(f.exits).toEqual([1]);
    expect(f.sdk.last.closed).toBe(true);
    expect(f.events).toContainEqual(expect.objectContaining({ type: "turn.terminal", turnId: "turn-1", status: "failed" }));
    await f.session.close();
  });
});
