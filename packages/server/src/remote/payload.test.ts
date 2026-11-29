// SPDX-License-Identifier: GPL-3.0-or-later
// 每次连接要传到服务器上的文件（审查 EDGE-2）：从源码跑、助手还没构建时报错里写要跑的命令。不碰真的文件系统。
import { describe, expect, it } from "vitest";
import { DEV_HELPER_BUILD_HINT, loadRemotePayload } from "./payload.ts";

const enoent = (f: string) => Object.assign(new Error(`ENOENT: no such file or directory, open '${f}'`), { code: "ENOENT" });

describe("loadRemotePayload", () => {
  const files: Record<string, string> = { "/app/remote-helper.mjs": "helper", "/app/claude-runner.mjs": "runner" };
  const read = async (f: string) => {
    if (!(f in files)) throw enoent(f);
    return Buffer.from(files[f]!);
  };

  it("助手和 runner 都读；runner 为 null 不传", async () => {
    const p = await loadRemotePayload({ helperFile: "/app/remote-helper.mjs", runnerFile: "/app/claude-runner.mjs", fromSource: false, read });
    expect(p.helper.toString()).toBe("helper");
    expect(p.runner?.toString()).toBe("runner");
    expect((await loadRemotePayload({ helperFile: "/app/remote-helper.mjs", runnerFile: null, fromSource: true, read })).runner).toBeNull();
  });

  it("从源码跑、助手没构建：报错里写 pnpm -F @opendots/remote-helper build", async () => {
    await expect(loadRemotePayload({ helperFile: "/src/packages/remote-helper/dist/remote-helper.mjs", runnerFile: null, fromSource: true, read })).rejects.toThrow(
      DEV_HELPER_BUILD_HINT,
    );
    expect(DEV_HELPER_BUILD_HINT).toContain("pnpm -F @opendots/remote-helper build");
  });

  it("打包版缺文件：原样报（包坏了，不叫你去构建）", async () => {
    await expect(loadRemotePayload({ helperFile: "/app/missing.mjs", runnerFile: null, fromSource: false, read })).rejects.toThrow(/ENOENT/);
    await expect(loadRemotePayload({ helperFile: "/app/missing.mjs", runnerFile: null, fromSource: false, read })).rejects.not.toThrow(DEV_HELPER_BUILD_HINT);
  });
});
