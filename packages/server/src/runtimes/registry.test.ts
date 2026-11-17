// SPDX-License-Identifier: GPL-3.0-or-later
// 按条目取驱动（m4-spec 2.5）：Codex 只有一个；Claude、ACP 按条目缓存，配置变了重建；停用的照样给；不存在的抛"配置不可用"。
import { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, codexCapabilities, type AgentDriver, type AgentRuntime } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { EffectFatalError } from "../types.ts";
import { RuntimeDriverRegistry } from "./registry.ts";

function fakeDriver(kind: AgentDriver["kind"], tag: string): AgentDriver & { tag: string } {
  return {
    tag,
    kind,
    capabilities: codexCapabilities(),
    probe: () => Promise.reject(new Error("不该检测")),
    openSession: () => Promise.reject(new Error("不该打开")),
  };
}

function setup() {
  const runtimes = new Map<string, AgentRuntime>();
  const built: string[] = [];
  const codex = fakeDriver("codex", "codex");
  const registry = new RuntimeDriverRegistry({
    codex,
    runtime: (id) => runtimes.get(id) ?? null,
    build: (rt) => {
      built.push(rt.id);
      return fakeDriver(rt.kind === "claude" ? "claude" : "acp", `${rt.id}#${built.length}`);
    },
  });
  const put = (o: Parameters<typeof fx.agentRuntime>[0]) => {
    const rt = fx.agentRuntime(o);
    runtimes.set(rt.id, rt);
    return rt;
  };
  return { runtimes, built, codex, registry, put };
}

const tagOf = (d: AgentDriver) => (d as AgentDriver & { tag: string }).tag;

describe("RuntimeDriverRegistry（m4-spec 2.5）", () => {
  it("rt:codex 和 kind 为 codex 的条目都给 Codex 的驱动，不查读模型也行", () => {
    const { registry, codex, put, built } = setup();
    expect(registry.driverFor(CODEX_RUNTIME_ID)).toBe(codex);
    put({ id: "rt:codex-2", kind: "codex", launch: null });
    expect(registry.driverFor("rt:codex-2")).toBe(codex);
    expect(built).toEqual([]);
  });

  it("Claude、ACP 按条目建一次、缓存；名字和检测结果变了不重建，启动命令、模型接口、认证变了重建", () => {
    const { registry, put, built } = setup();
    put({ id: CLAUDE_RUNTIME_ID, kind: "claude", launch: null, claude: { auth: "subscription", configDir: null, executable: null } });
    put({ id: "rt:acp:a" });
    const c1 = registry.driverFor(CLAUDE_RUNTIME_ID);
    expect(c1.kind).toBe("claude");
    expect(registry.driverFor(CLAUDE_RUNTIME_ID)).toBe(c1);
    expect(registry.driverFor("rt:acp:a").kind).toBe("acp");
    expect(built).toEqual([CLAUDE_RUNTIME_ID, "rt:acp:a"]);

    // 只改名字、检测结果：不重建
    put({ id: "rt:acp:a", name: "改个名", status: { state: "ready", version: "1.0.0" } });
    const a1 = registry.driverFor("rt:acp:a");
    expect(built).toHaveLength(2);
    // 改了启动命令：重建
    put({ id: "rt:acp:a", launch: { command: "/usr/bin/other", args: [], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels: {} } });
    const a2 = registry.driverFor("rt:acp:a");
    expect(a2).not.toBe(a1);
    expect(built).toEqual([CLAUDE_RUNTIME_ID, "rt:acp:a", "rt:acp:a"]);
    // 改了认证：重建
    put({ id: CLAUDE_RUNTIME_ID, kind: "claude", launch: null, claude: { auth: "api_key", configDir: null, executable: null } });
    expect(registry.driverFor(CLAUDE_RUNTIME_ID)).not.toBe(c1);
  });

  it("停用的条目照样给驱动（已经派出的 Agent 要能恢复会话）", () => {
    const { registry, put } = setup();
    put({ id: "rt:acp:off", enabled: false });
    expect(registry.driverFor("rt:acp:off").kind).toBe("acp");
  });

  it("不存在的条目抛 config_mismatch，缓存一并扔掉", () => {
    const { registry, runtimes, put, built } = setup();
    put({ id: "rt:acp:gone" });
    registry.driverFor("rt:acp:gone");
    runtimes.delete("rt:acp:gone");
    let err: unknown = null;
    try {
      registry.driverFor("rt:acp:gone");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EffectFatalError);
    expect((err as EffectFatalError).failureKind).toBe("config_mismatch");
    expect((err as Error).message).toContain("rt:acp:gone");
    // 同名的条目又建出来：按新的建，不用旧的
    put({ id: "rt:acp:gone" });
    registry.driverFor("rt:acp:gone");
    expect(built).toEqual(["rt:acp:gone", "rt:acp:gone"]);
  });

  it("reload 只在配置变了时扔掉缓存；forget、reloadAll 扔掉缓存，下次按新的建", () => {
    const { registry, put, built } = setup();
    put({ id: "rt:acp:x" });
    put({ id: "rt:acp:y" });
    const x1 = registry.driverFor("rt:acp:x");
    // 检测结果更新（runtime.updated）：留着原来的驱动
    registry.reload(put({ id: "rt:acp:x", status: { state: "ready" } }));
    expect(registry.driverFor("rt:acp:x")).toBe(x1);
    // 启动命令改了
    registry.reload(put({ id: "rt:acp:x", launch: { command: "/usr/bin/agent", args: ["--acp", "--v2"], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels: {} } }));
    const x2 = registry.driverFor("rt:acp:x");
    expect(tagOf(x2)).not.toBe(tagOf(x1));
    registry.forget("rt:acp:x");
    registry.driverFor("rt:acp:x");
    registry.driverFor("rt:acp:y");
    registry.reloadAll();
    registry.driverFor("rt:acp:x");
    registry.driverFor("rt:acp:y");
    expect(built).toEqual(["rt:acp:x", "rt:acp:x", "rt:acp:x", "rt:acp:y", "rt:acp:x", "rt:acp:y"]);
  });
});
