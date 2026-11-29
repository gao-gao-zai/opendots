// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的 Agent 的目录（P1 复核第 3 条）：fs.mkdirp 助手不支持时按 config_mismatch 报（不白耗重试），断线按 MachineUnavailableError。
import { describe, expect, it } from "vitest";
import { ConnectionClosedError, RemoteOpError } from "@opendots/remote-helper/protocol";
import { EffectFatalError } from "../types.ts";
import { createRemoteAgentDirs } from "./dirs.ts";
import { isMachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";
import { remoteAgentTmpDir } from "./paths.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";

function fakeSession(fail: Error | null): { s: LocalMuxSession; calls: unknown[] } {
  const calls: unknown[] = [];
  const s = {
    isClosed: false,
    request: async (op: string, params: unknown) => {
      calls.push({ op, params });
      if (fail) throw fail;
      return {};
    },
  } as unknown as LocalMuxSession;
  return { s, calls };
}

describe("createRemoteAgentDirs", () => {
  it("私有临时目录按服务器的 home 算；Codex 只给工作区可写的；没探测过算连不上", () => {
    const dirs = createRemoteAgentDirs({ home: (id) => (id === "mch_1" ? "/home/u" : null), instanceId: () => INSTANCE, session: () => null });
    expect(dirs.agentTmpDir("mch_1", "agt_1", "codex", "workspace_write")).toBe(remoteAgentTmpDir("/home/u", INSTANCE, "agt_1"));
    expect(dirs.agentTmpDir("mch_1", "agt_1", "codex", "read_only")).toBeNull();
    expect(dirs.agentTmpDir("mch_1", "agt_1", "claude", "read_only")).toBe(remoteAgentTmpDir("/home/u", INSTANCE, "agt_1"));
    let e: unknown = null;
    try {
      dirs.agentTmpDir("mch_2", "agt_1", "claude", "read_only");
    } catch (x) {
      e = x;
    }
    expect(isMachineUnavailableError(e)).toBe(true);
  });

  it("mkdirp：经助手的 fs.mkdirp；没连着、连接断了是 MachineUnavailableError；助手不支持是 config_mismatch；别的错原样抛", async () => {
    const ok = fakeSession(null);
    const dirs = (s: LocalMuxSession | null) => createRemoteAgentDirs({ home: () => "/home/u", instanceId: () => INSTANCE, session: () => s });
    await dirs(ok.s).mkdirp("mch_1", "/home/u/x");
    expect(ok.calls).toEqual([{ op: "fs.mkdirp", params: { path: "/home/u/x" } }]);

    expect(isMachineUnavailableError(await dirs(null).mkdirp("mch_1", "/x").catch((e: unknown) => e))).toBe(true);
    expect(isMachineUnavailableError(await dirs(fakeSession(new ConnectionClosedError()).s).mkdirp("mch_1", "/x").catch((e: unknown) => e))).toBe(true);

    const unsupported = await dirs(fakeSession(new RemoteOpError("unsupported_op", "没有 fs.mkdirp")).s).mkdirp("mch_1", "/x").catch((e: unknown) => e);
    expect(unsupported).toBeInstanceOf(EffectFatalError);
    expect((unsupported as EffectFatalError).failureKind).toBe("config_mismatch");

    const other = new RemoteOpError("failed", "磁盘满了");
    expect(await dirs(fakeSession(other).s).mkdirp("mch_1", "/x").catch((e: unknown) => e)).toBe(other);
  });
});
