// SPDX-License-Identifier: GPL-3.0-or-later
// 按条目取驱动（m4-spec 2.5）：Codex 只有一个；Claude、ACP 按条目缓存，配置变了重建；停用的照样给；不存在的抛"配置不可用"。
import { ANTIGRAVITY_RUNTIME_ID, CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, codexCapabilities, type AgentDriver, type AgentRuntime } from "@opendots/contracts";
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
      return fakeDriver(rt.kind, `${rt.id}#${built.length}`);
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
    expect(registry.driverFor(CODEX_RUNTIME_ID, null)).toBe(codex);
    put({ id: "rt:codex-2", kind: "codex", launch: null });
    expect(registry.driverFor("rt:codex-2", null)).toBe(codex);
    expect(built).toEqual([]);
  });

  it("Claude、ACP 按条目建一次、缓存；名字和检测结果变了不重建，启动命令、模型接口、认证变了重建", () => {
    const { registry, put, built } = setup();
    put({ id: CLAUDE_RUNTIME_ID, kind: "claude", launch: null, claude: { auth: "subscription", configDir: null, executable: null } });
    put({ id: "rt:acp:a" });
    const c1 = registry.driverFor(CLAUDE_RUNTIME_ID, null);
    expect(c1.kind).toBe("claude");
    expect(registry.driverFor(CLAUDE_RUNTIME_ID, null)).toBe(c1);
    expect(registry.driverFor("rt:acp:a", null).kind).toBe("acp");
    expect(built).toEqual([CLAUDE_RUNTIME_ID, "rt:acp:a"]);

    // 只改名字、检测结果：不重建
    put({ id: "rt:acp:a", name: "改个名", status: { state: "ready", version: "1.0.0" } });
    const a1 = registry.driverFor("rt:acp:a", null);
    expect(built).toHaveLength(2);
    // 改了启动命令：重建
    put({ id: "rt:acp:a", launch: { command: "/usr/bin/other", args: [], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels: {} } });
    const a2 = registry.driverFor("rt:acp:a", null);
    expect(a2).not.toBe(a1);
    expect(built).toEqual([CLAUDE_RUNTIME_ID, "rt:acp:a", "rt:acp:a"]);
    // 改了认证：重建
    put({ id: CLAUDE_RUNTIME_ID, kind: "claude", launch: null, claude: { auth: "api_key", configDir: null, executable: null } });
    expect(registry.driverFor(CLAUDE_RUNTIME_ID, null)).not.toBe(c1);
  });

  it("停用的条目照样给驱动（已经派出的 Agent 要能恢复会话）", () => {
    const { registry, put } = setup();
    put({ id: "rt:acp:off", enabled: false });
    expect(registry.driverFor("rt:acp:off", null).kind).toBe("acp");
  });

  it("Antigravity 沙箱探测变更后重建驱动，不在远端机器上建驱动", () => {
    const { registry, put, built } = setup();
    const id = ANTIGRAVITY_RUNTIME_ID;
    const runtime = put({ id, kind: "antigravity", launch: null });
    const before = registry.driverFor(id, null);
    registry.reload(put({ ...runtime, status: { state: "ready", antigravitySandbox: { mode: "os", available: true } } }));
    const after = registry.driverFor(id, null);
    expect(after).not.toBe(before);
    expect(after.kind).toBe("antigravity");
    registry.reload(put({ ...runtime, status: { state: "ready", antigravitySandbox: { mode: "os", available: true, message: "重新探测成功" } } }));
    expect(registry.driverFor(id, null)).toBe(after);
    const machineId = "mch_00000000-0000-7000-8000-000000000001";
    put({ ...runtime, machineId });
    expect(() => registry.driverFor(id, machineId)).toThrow(/Antigravity 只支持本机/);
    expect(built).toEqual([id, id]);
  });

  it("不存在的条目抛 config_mismatch，缓存一并扔掉", () => {
    const { registry, runtimes, put, built } = setup();
    put({ id: "rt:acp:gone" });
    registry.driverFor("rt:acp:gone", null);
    runtimes.delete("rt:acp:gone");
    let err: unknown = null;
    try {
      registry.driverFor("rt:acp:gone", null);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EffectFatalError);
    expect((err as EffectFatalError).failureKind).toBe("config_mismatch");
    expect((err as Error).message).toContain("rt:acp:gone");
    // 同名的条目又建出来：按新的建，不用旧的
    put({ id: "rt:acp:gone" });
    registry.driverFor("rt:acp:gone", null);
    expect(built).toEqual(["rt:acp:gone", "rt:acp:gone"]);
  });

  it("reload 只在配置变了时扔掉缓存；forget、reloadAll 扔掉缓存，下次按新的建", () => {
    const { registry, put, built } = setup();
    put({ id: "rt:acp:x" });
    put({ id: "rt:acp:y" });
    const x1 = registry.driverFor("rt:acp:x", null);
    // 检测结果更新（runtime.updated）：留着原来的驱动
    registry.reload(put({ id: "rt:acp:x", status: { state: "ready" } }));
    expect(registry.driverFor("rt:acp:x", null)).toBe(x1);
    // 启动命令改了
    registry.reload(put({ id: "rt:acp:x", launch: { command: "/usr/bin/agent", args: ["--acp", "--v2"], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels: {} } }));
    const x2 = registry.driverFor("rt:acp:x", null);
    expect(tagOf(x2)).not.toBe(tagOf(x1));
    registry.forget("rt:acp:x");
    registry.driverFor("rt:acp:x", null);
    registry.driverFor("rt:acp:y", null);
    registry.reloadAll();
    registry.driverFor("rt:acp:x", null);
    registry.driverFor("rt:acp:y", null);
    expect(built).toEqual(["rt:acp:x", "rt:acp:x", "rt:acp:x", "rt:acp:y", "rt:acp:x", "rt:acp:y"]);
  });

  // 里程碑 7（m7-spec 8.1、12.3，A1 块）：服务器上的条目一个一个建（buildRemote），机器对不上就 config_mismatch。
  describe("服务器上的条目", () => {
    const M1 = "mch_00000000-0000-7000-8000-000000000001";
    const M2 = "mch_00000000-0000-7000-8000-000000000002";
    function remoteSetup() {
      const base = setup();
      const remoteBuilt: string[] = [];
      const registry = new RuntimeDriverRegistry({
        codex: base.codex,
        runtime: (id) => base.runtimes.get(id) ?? null,
        build: () => {
          throw new Error("本机的 build 不该用");
        },
        buildRemote: (rt) => {
          remoteBuilt.push(rt.id);
          return fakeDriver(rt.kind, `${rt.id}#${remoteBuilt.length}`);
        },
      });
      const putRemote = (machineId: string, remote: AgentRuntime["remote"] = { executable: null, configDir: null, readUserSettings: null }) =>
        base.put({ id: `rt:codex@${machineId}`, kind: "codex", name: `Codex@${machineId.slice(-1)}`, source: "machine", launch: null, machineId, remote });
      return { ...base, registry, remoteBuilt, putRemote };
    }

    it("远端 Codex 条目用 buildRemote 建（不是本机的 Codex 驱动），按条目缓存；remote 设置变了重建", () => {
      const { registry, codex, putRemote, remoteBuilt } = remoteSetup();
      putRemote(M1);
      const d1 = registry.driverFor(`rt:codex@${M1}`, M1);
      expect(d1).not.toBe(codex);
      expect(registry.driverFor(`rt:codex@${M1}`, M1)).toBe(d1);
      registry.reload(putRemote(M1, { executable: "/opt/codex", configDir: null, readUserSettings: null }));
      expect(registry.driverFor(`rt:codex@${M1}`, M1)).not.toBe(d1);
      expect(remoteBuilt).toEqual([`rt:codex@${M1}`, `rt:codex@${M1}`]);
    });

    it("机器对不上：本机的 Agent 拿远端条目、远端的 Agent 拿本机条目或别的机器的条目，一律 config_mismatch", () => {
      const { registry, putRemote, put, remoteBuilt } = remoteSetup();
      putRemote(M1);
      put({ id: "rt:acp:a" });
      const mismatch = (fn: () => unknown) => {
        try {
          fn();
          expect.unreachable();
        } catch (e) {
          expect(e).toBeInstanceOf(EffectFatalError);
          expect((e as EffectFatalError).failureKind).toBe("config_mismatch");
        }
      };
      mismatch(() => registry.driverFor(`rt:codex@${M1}`, null));
      mismatch(() => registry.driverFor(`rt:codex@${M1}`, M2));
      mismatch(() => registry.driverFor(CODEX_RUNTIME_ID, M1));
      mismatch(() => registry.driverFor("rt:acp:a", M1));
      expect(remoteBuilt).toEqual([]);
    });

    it("没给 buildRemote：远端条目 config_mismatch", () => {
      const { registry, put } = setup();
      put({ id: `rt:codex@${M1}`, kind: "codex", source: "machine", launch: null, machineId: M1, remote: { executable: null, configDir: null, readUserSettings: null } });
      expect(() => registry.driverFor(`rt:codex@${M1}`, M1)).toThrow(EffectFatalError);
    });
  });
});
