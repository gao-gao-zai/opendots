// SPDX-License-Identifier: GPL-3.0-or-later
// 本机密钥的绊线（m7-spec 8.4 末条，A1 块）：只查本机拼的部分，只报名字和位置。
import { describe, expect, it } from "vitest";
import { assertNoLocalSecrets, LocalSecretInRemoteSpawnError, TRIPWIRE_MIN_LENGTH } from "./tripwire.ts";

const base = { command: "codex", args: ["app-server"], cwd: "/home/u/repo", env: { PATH: "/usr/bin" } };
const secrets = [
  { name: "openai", value: "sk-aaaaaaaaaaaa" },
  { name: "gh", value: "ghp_bbbbbbbbbbbb" },
];

function caught(fn: () => void): LocalSecretInRemoteSpawnError {
  try {
    fn();
  } catch (e) {
    if (e instanceof LocalSecretInRemoteSpawnError) return e;
    throw e;
  }
  throw new Error("没有拦下");
}

describe("assertNoLocalSecrets", () => {
  it("没有本机密钥：放行", () => {
    expect(() => assertNoLocalSecrets(base, secrets)).not.toThrow();
  });

  it("命令、参数、工作目录、环境变量的名字和值里出现了：拦下，只报名字和位置", () => {
    const e = caught(() => assertNoLocalSecrets({ ...base, args: ["--k", "x-sk-aaaaaaaaaaaa"], env: { PATH: "/usr/bin", GH: "ghp_bbbbbbbbbbbb" } }, secrets));
    expect(e.secretNames).toEqual(["gh", "openai"]);
    expect(e.message).toContain("第 2 个参数");
    expect(e.message).toContain("环境变量 GH");
    expect(e.message).not.toContain("sk-aaaaaaaaaaaa");
    expect(e.message).not.toContain("ghp_bbbbbbbbbbbb");
    expect(caught(() => assertNoLocalSecrets({ ...base, cwd: "/tmp/sk-aaaaaaaaaaaa" }, secrets)).message).toContain("工作目录");
    expect(caught(() => assertNoLocalSecrets({ ...base, command: "/x/ghp_bbbbbbbbbbbb" }, secrets)).message).toContain("命令");
    expect(caught(() => assertNoLocalSecrets({ ...base, env: { [`K_${"Z".repeat(10)}`]: "1" } }, [{ name: "n", value: "Z".repeat(10) }])).message).toContain("环境变量名");
  });

  it(`短于 ${TRIPWIRE_MIN_LENGTH} 个字的值不比`, () => {
    expect(() => assertNoLocalSecrets({ ...base, args: ["abc"] }, [{ name: "short", value: "abc" }])).not.toThrow();
  });
});
