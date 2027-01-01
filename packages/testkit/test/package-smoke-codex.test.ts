// SPDX-License-Identifier: GPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LoginGeneration, probeCodex, silentAdapterLogger } from "@opendots/adapter-codex";
import { recordingCodex } from "../e2e/package-smoke/fakes.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "od-package-codex-"));
  roots.push(root);
  const env = { HOME: join(root, "home"), TMPDIR: join(root, "tmp"), CODEX_HOME: join(root, "codex-home") };
  for (const path of Object.values(env)) mkdirSync(path, { recursive: true });
  return { root, env, codex: recordingCodex(join(root, "bin")) };
}

describe.skipIf(process.platform !== "linux")("Linux 包冒烟的 dispatch 假 Codex", () => {
  it("通过真实适配器的版本、登录、模型及账号检测，不把 model/list 失败当成 ready", async () => {
    const { codex, env } = fixture();
    const result = await probeCodex({
      codexBinary: codex.binary,
      env,
      platform: "linux",
      windowsSandbox: null,
      loginTracker: new LoginGeneration(),
      logger: silentAdapterLogger,
      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ version: "0.169.0", loggedIn: true, models: ["gpt-fake"], message: null });
    expect(result.state).toBeUndefined();
    expect(result.diagnostic).toBeUndefined();
    expect(codex.calls().find((c) => c.argv[0] === "app-server")?.rpcMethods)
      .toEqual(["initialize", "initialized", "model/list", "account/read"]);
  });

  it.each(["thread/start", "thread/resume", "turn/start", "unexpected/method"])("记录并拒绝 %s，保留派出后失败的退路", (method) => {
    const { codex, env, root } = fixture();
    const input = [
      { id: 1, method: "initialize", params: {} },
      { method: "initialized" },
      { id: 2, method, params: {} },
    ].map((m) => JSON.stringify(m)).join("\n") + "\n";
    const result = spawnSync(codex.binary, ["app-server"], { cwd: root, env, input, encoding: "utf8", timeout: 5000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(3);
    expect(result.stderr).toContain(`dispatch stub rejects ${method}`);
    expect(codex.calls()).toHaveLength(1);
    expect(codex.calls()[0]!.rpcMethods).toEqual(["initialize", "initialized", method]);
  });
});
