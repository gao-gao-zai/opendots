// SPDX-License-Identifier: MIT
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { executeLocalSearch, localSearchPathProblem, localSearchRoot, validateLocalSearch, type SearchSnapshot, type SearchSnapshotRequest, type SearchSnapshotReader } from "../src/local-search.ts";
import { localSearchToolName, LOCAL_SEARCH_TOOLS } from "../src/local-search-mcp.ts";
import type { PermissionContext } from "../src/permissions.ts";
import { RunnerSession } from "../src/session.ts";
import { FakeSdk, fakeAutoInit, tick } from "./helpers.ts";
import { openParams } from "./replay.ts";

const cwd = path.resolve("workspace");
const ctx: PermissionContext = { agentId: "a", generation: 1, preset: "workspace_write", cwd, tmpDir: null, stateDir: null, denyRead: [path.join(cwd, "private")] };
const snapshot: SearchSnapshot = { entries: [
  { path: path.join(cwd, "src"), directory: true },
  { path: path.join(cwd, "readme.md"), directory: false, text: "Needle\nother\nneedle" },
  { path: path.join(cwd, "src", "app.ts"), directory: false, text: "const needle = 1;\nconst x = 2;" },
], truncated: false, skipped: 3 };

describe("受控本地搜索", () => {
  it("UNC、设备、父目录跳转、越界和禁读根在调用读取器前拒绝", async () => {
    const reader = vi.fn(async (_request: SearchSnapshotRequest) => snapshot);
    for (const root of ["//host/share/path", "\\\\host\\share", "\\Device\\Mup\\host\\share", "linked/../file", path.dirname(cwd), path.join(cwd, "private")]) {
      await expect(executeLocalSearch("Grep", { path: root, pattern: "x" }, ctx, undefined, reader)).rejects.toThrow();
    }
    expect(reader).not.toHaveBeenCalled();
    expect(localSearchPathProblem("a\0b")).toContain("无效");
    expect(localSearchRoot(ctx, {})).toBe(cwd);
    if (process.platform === "win32") {
      for (const root of ["C:foo", "C:", "C:\\file:stream", "C:\\NUL.txt", "C:\\file."]) expect(localSearchPathProblem(root)).not.toBeNull();
    }
  });

  it("递归 Glob、Grep 各输出模式和非递归 LS 使用同一受控快照", async () => {
    const reader = vi.fn(async (_request: SearchSnapshotRequest) => snapshot);
    const glob = JSON.parse(await executeLocalSearch("Glob", { pattern: "**/*.ts" }, ctx, undefined, reader));
    expect(glob.results).toEqual([{ path: path.join(cwd, "src", "app.ts"), directory: false }]);
    expect(glob.skipped).toBe(3);
    const brace = JSON.parse(await executeLocalSearch("Glob", { pattern: "**/*.{ts,md}" }, ctx, undefined, reader));
    expect(brace.results).toHaveLength(2);
    const characterClass = JSON.parse(await executeLocalSearch("Glob", { pattern: "src/app.[jt]s" }, ctx, undefined, reader));
    expect(characterClass.results).toHaveLength(1);
    const negativeClass = JSON.parse(await executeLocalSearch("Glob", { pattern: "src[!x]app.ts" }, ctx, undefined, reader));
    expect(negativeClass.results).toEqual([]);
    const grep = JSON.parse(await executeLocalSearch("Grep", { pattern: "needle", "-i": true, output_mode: "content" }, ctx, undefined, reader));
    expect(grep.results).toHaveLength(3);
    const counts = JSON.parse(await executeLocalSearch("Grep", { pattern: "needle", "-i": true, output_mode: "count", glob: "*.md" }, ctx, undefined, reader));
    expect(counts.results).toEqual([{ path: path.join(cwd, "readme.md"), count: 2 }]);
    const nestedFilter = JSON.parse(await executeLocalSearch("Grep", { pattern: "needle", glob: "*.ts" }, ctx, undefined, reader));
    expect(nestedFilter.results).toEqual([{ path: path.join(cwd, "src", "app.ts") }]);
    const ls = JSON.parse(await executeLocalSearch("LS", {}, ctx, undefined, reader));
    expect(ls.results).toHaveLength(2);
    expect(reader.mock.calls.at(-1)?.[0]).toMatchObject({ contents: false, maxDepth: 1, maxEntries: 10_000 });
  });

  it("无效参数、无效正则、截断及取消有明确结果", async () => {
    expect(() => validateLocalSearch("Grep", { pattern: "x", multiline: true }, ctx)).toThrow("不支持");
    for (const head_limit of [0, 501, 1.5]) expect(() => validateLocalSearch("Grep", { pattern: "x", head_limit }, ctx)).toThrow("整数");
    await expect(executeLocalSearch("Grep", { pattern: "[" }, ctx, undefined, async () => snapshot)).rejects.toThrow("表达式无效");
    const result = JSON.parse(await executeLocalSearch("Grep", { pattern: "needle", "-i": true, head_limit: 1 }, ctx, undefined, async () => snapshot));
    expect(result.results).toHaveLength(1);
    expect(result.truncated).toBe(true);
    const ac = new AbortController(); ac.abort();
    const reader = vi.fn(async () => snapshot);
    await expect(executeLocalSearch("LS", {}, ctx, ac.signal, reader)).rejects.toThrow();
    expect(reader).not.toHaveBeenCalled();
  });

  it("恶意正则在独立 Worker 中超时，主会话仍可取消", async () => {
    const large = { entries: [{ path: path.join(cwd, "file"), directory: false, text: "a".repeat(100_000) + "!" }], truncated: false, skipped: 0 };
    await expect(executeLocalSearch("Grep", { pattern: "(a+)+$" }, ctx, undefined, async () => large)).rejects.toThrow("超时");
  });
});

async function sessionFixture(initChange?: (init: Record<string, unknown>) => void, reader: SearchSnapshotReader = vi.fn(async () => snapshot)) {
  const sdk = new FakeSdk();
  sdk.onQuery = (q) => { q.onPush = (m) => {
    if (m.shouldQuery !== false) return;
    const init = fakeAutoInit(q); initChange?.(init); q.emit(init);
    q.emit({ type: "result", subtype: "success", is_error: false, num_turns: 0, user_message_uuids: [m.uuid] });
  }; };
  const events: unknown[] = [];
  const session = new RunnerSession({ sdk, executablePath: null, isRoot: false, sink: { event: (e) => events.push(e), output: () => {}, log: () => {} }, exit: () => {}, searchSnapshot: reader });
  const opening = session.open(openParams({ nativeAutoReview: true, cwd, tmpDir: null, stateDir: null, denyRead: ctx.denyRead }));
  opening.catch(() => {});
  await tick();
  return { sdk, session, reader, events, opening };
}

describe("离线搜索接线与权限上限", () => {
  it("关闭原生递归工具，别名指向受控 MCP；未核对、伪造和重复调用均拒绝", async () => {
    const f = await sessionFixture(); await f.opening;
    expect(f.sdk.last.options.disallowedTools).toEqual(expect.arrayContaining([...LOCAL_SEARCH_TOOLS]));
    expect(f.sdk.last.options.toolAliases).toEqual(Object.fromEntries(LOCAL_SEARCH_TOOLS.map((tool) => [tool, localSearchToolName(tool)])));
    expect(f.sdk.last.options.allowedTools).toEqual(["mcp__opendots__submit_report", ...LOCAL_SEARCH_TOOLS.map(localSearchToolName)]);
    const handler = f.sdk.searchTools.get("Grep")!.handler;
    expect(await handler({ pattern: "needle" }, {})).toMatchObject({ isError: true });
    f.session.turnStart({ turnId: "t1", uuid: "u1", text: "search" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const input = { pattern: "needle", "-i": true };
    const approval = await pre({ hook_event_name: "PreToolUse", tool_name: localSearchToolName("Grep"), tool_input: input, tool_use_id: "s1" }, "s1", { signal: new AbortController().signal });
    const output = approval.hookSpecificOutput;
    expect(output).not.toHaveProperty("permissionDecision");
    const updated = output && "updatedInput" in output ? output.updatedInput! : {};
    expect(await handler({ ...updated, pattern: "other" }, {})).toMatchObject({ isError: true });
    expect(f.reader).not.toHaveBeenCalled();
    const second = await pre({ hook_event_name: "PreToolUse", tool_name: localSearchToolName("Grep"), tool_input: input, tool_use_id: "s2" }, "s2", { signal: new AbortController().signal });
    const payload = second.hookSpecificOutput && "updatedInput" in second.hookSpecificOutput ? second.hookSpecificOutput.updatedInput! : {};
    expect(await handler(payload, {})).not.toHaveProperty("isError");
    expect(f.reader).toHaveBeenCalledTimes(1);
    expect(await handler(payload, {})).toMatchObject({ isError: true });
    await f.session.close(); expect(f.sdk.searchServerClosed).toBe(true);
  });

  it("禁读子树留给读取器逐项过滤；禁读根及越界根直接拒绝并返回理由", async () => {
    const f = await sessionFixture(); await f.opening;
    f.session.turnStart({ turnId: "t", uuid: "u", text: "search" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    for (const root of [path.join(cwd, "private"), path.dirname(cwd)]) {
      expect(await pre({ hook_event_name: "PreToolUse", tool_name: localSearchToolName("LS"), tool_input: { path: root }, tool_use_id: root }, root, { signal: new AbortController().signal })).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: expect.any(String) } });
    }
    expect(f.reader).not.toHaveBeenCalled();
    await f.session.close();
  });

  it("轮次终结后旧能力不能在新轮次执行；运行中的搜索随中断取消", async () => {
    let started!: () => void;
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    const reader = vi.fn((_request: unknown, signal?: AbortSignal): Promise<SearchSnapshot> => new Promise((_resolve, reject) => { started(); signal!.addEventListener("abort", () => reject(new Error("搜索已取消")), { once: true }); }));
    const f = await sessionFixture(undefined, reader); await f.opening;
    f.session.turnStart({ turnId: "t1", uuid: "u1", text: "search" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const make = async (id: string) => {
      const hook = await pre({ hook_event_name: "PreToolUse", tool_name: localSearchToolName("LS"), tool_input: {}, tool_use_id: id }, id, { signal: new AbortController().signal });
      return hook.hookSpecificOutput && "updatedInput" in hook.hookSpecificOutput ? hook.hookSpecificOutput.updatedInput! : {};
    };
    const old = await make("old");
    f.session.handle({ type: "result", subtype: "success", is_error: false, user_message_uuids: ["u1"] });
    f.session.turnStart({ turnId: "t2", uuid: "u2", text: "search" });
    const handler = f.sdk.searchTools.get("LS")!.handler;
    expect(await handler(old, {})).toMatchObject({ isError: true });
    const running = handler(await make("new"), {}); await didStart;
    await f.session.interrupt({ turnId: "t2" });
    expect(await running).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("取消") }] });
    await f.session.close();
  });

  it("中断等待期间不再发搜索 permit，已经发出的 permit 也不能执行", async () => {
    const f = await sessionFixture(); await f.opening;
    f.session.turnStart({ turnId: "t", uuid: "u", text: "search" });
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const raw = (id: string) => ({ hook_event_name: "PreToolUse", tool_name: localSearchToolName("LS"), tool_input: {}, tool_use_id: id });
    const signal = new AbortController().signal;
    const before = await pre(raw("before"), "before", { signal });
    const payload = before.hookSpecificOutput && "updatedInput" in before.hookSpecificOutput ? before.hookSpecificOutput.updatedInput! : {};
    let stopped!: () => void;
    f.sdk.last.interrupt = vi.fn(() => new Promise<{ still_queued: string[] }>((resolve) => { stopped = () => resolve({ still_queued: [] }); }));
    const stopping = f.session.interrupt({ turnId: "t" });
    const after = await pre(raw("after"), "after", { signal });
    expect(after.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("正在中断") });
    expect(after.hookSpecificOutput).not.toHaveProperty("updatedInput");
    expect(await f.sdk.searchTools.get("LS")!.handler(payload, {})).toMatchObject({ isError: true });
    expect(f.reader).not.toHaveBeenCalled();
    stopped(); await stopping; await f.session.close();
  });

  it("缺工具、MCP 未连上或原生递归工具重新出现都会拒绝启动", async () => {
    for (const change of [
      (init: Record<string, unknown>) => { init.tools = []; },
      (init: Record<string, unknown>) => { init.mcp_servers = []; },
      (init: Record<string, unknown>) => { (init.tools as string[]).push("Grep"); },
    ]) {
      const f = await sessionFixture(change);
      await expect(f.opening).rejects.toThrow();
      expect(f.sdk.last.closed).toBe(true);
    }
  });

  it("钩子权限检查取消后，已发放但未执行的搜索不能读取文件", async () => {
    const f = await sessionFixture(); await f.opening;
    f.session.turnStart({ turnId: "t", uuid: "u", text: "search" });
    const cancel = new AbortController();
    const pre = f.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!;
    const hook = await pre({ hook_event_name: "PreToolUse", tool_name: localSearchToolName("LS"), tool_input: {}, tool_use_id: "cancelled" }, "cancelled", { signal: cancel.signal });
    const payload = hook.hookSpecificOutput && "updatedInput" in hook.hookSpecificOutput ? hook.hookSpecificOutput.updatedInput! : {};
    cancel.abort();
    expect(await f.sdk.searchTools.get("LS")!.handler(payload, {})).toMatchObject({ isError: true });
    expect(f.reader).not.toHaveBeenCalled();
    await f.session.close();
  });
});
