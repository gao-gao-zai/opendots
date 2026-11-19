// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 E 块：密钥库的决策函数（m5-spec 9.6、9.7、9.10、9.11）。vault.rekey 的密钥名集合核对；
// vault.reset 删掉所有密钥、发 vault_reset 通知；vault.record 记下模式；vault.unlocked 错满 5 次发通知；vault.passphrase_failures（已解锁时验口令连错）发同一种通知。只认 actor=runtime。
import { describe, expect, it } from "vitest";
import { CoreSim } from "../src/testing.ts";
import { enableClaude, enableDsh, ensureBuiltin } from "./m4-a-helpers.ts";

const K1 = "1".repeat(32);
const K2 = "2".repeat(32);

function withSecrets(names: string[]): CoreSim {
  const s = new CoreSim();
  for (const name of names) s.run("user", { type: "secret.put", payload: { name, ciphertext: `ct-${name}`, nonce: `n-${name}` } });
  return s;
}

function record(s: CoreSim, keyId = K1, mode: "default" | "passphrase" = "default", reason = "record") {
  return s.run("runtime", { type: "vault.record", payload: { keyId, mode, reason } });
}

const sec = (name: string) => ({ name, ciphertext: `new-${name}`, nonce: `nn-${name}` });

describe("vault.rekey", () => {
  it("库里还没记下 keyId：不能轮换", () => {
    const s = withSecrets(["A"]);
    const r = s.try("runtime", { type: "vault.rekey", payload: { keyId: K2, mode: "default", secrets: [sec("A")] } });
    expect(r).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("密钥名集合一模一样：每个密钥一条 secret.updated，加一条 vault.updated（默认 → 口令是 enable_passphrase）", () => {
    const s = withSecrets(["A", "B"]);
    record(s);
    const r = s.run("runtime", { type: "vault.rekey", payload: { keyId: K2, mode: "passphrase", secrets: [sec("B"), sec("A")] } });
    expect(r.events.map((e) => e.type)).toEqual(["secret.updated", "secret.updated", "vault.updated"]);
    expect(r.events[0]).toMatchObject({ payload: { name: "B", deleted: false, ciphertext: "new-B", nonce: "nn-B" } });
    expect(s.state.platformState("vault")).toMatchObject({ mode: "passphrase", keyId: K2, reason: "enable_passphrase" });
    expect(s.state.platformState("vault")!.rotatedAt).not.toBeNull();
    // 口令模式下再轮换是 rotate
    const r2 = s.run("runtime", { type: "vault.rekey", payload: { keyId: K1, mode: "passphrase", secrets: [sec("A"), sec("B")] } });
    expect(r2.result).toMatchObject({ reason: "rotate" });
  });

  it.each([
    ["少了一个", [sec("A")]],
    ["多了一个", [sec("A"), sec("B"), sec("C")]],
    ["换了一个", [sec("A"), sec("C")]],
    ["重复", [sec("A"), sec("A")]],
  ])("集合不一样（%s）：conflict，什么都不发", (_label, secrets) => {
    const s = withSecrets(["A", "B"]);
    record(s);
    const before = s.state.platformState("vault");
    const r = s.try("runtime", { type: "vault.rekey", payload: { keyId: K2, mode: "default", secrets } });
    expect(r).toMatchObject({ ok: false, code: "conflict" });
    expect(s.state.platformState("vault")).toEqual(before);
  });

  it("没有密钥时也能轮换（空集合）", () => {
    const s = new CoreSim();
    record(s);
    const r = s.run("runtime", { type: "vault.rekey", payload: { keyId: K2, mode: "default", secrets: [] } });
    expect(r.events.map((e) => e.type)).toEqual(["vault.updated"]);
  });

  it("只认平台内部：你、Dot、外部程序都不行", () => {
    const s = withSecrets(["A"]);
    record(s);
    for (const actor of ["user", "dot", "client", "executor"] as const) {
      const r = s.try(actor, { type: "vault.rekey", payload: { keyId: K2, mode: "default", secrets: [sec("A")] } });
      expect(r.ok).toBe(false);
    }
    expect(s.try("user", { type: "vault.record", payload: { keyId: K2, mode: "default", reason: "x" } }).ok).toBe(false);
    expect(s.try("user", { type: "vault.reset", payload: { keyId: K2, mode: "default" } }).ok).toBe(false);
    expect(s.try("user", { type: "vault.unlocked", payload: { failedAttempts: 0 } }).ok).toBe(false);
    expect(s.try("user", { type: "vault.passphrase_failures", payload: { failedAttempts: 5 } }).ok).toBe(false);
  });
});

describe("vault.reset", () => {
  it("每个密钥一条 secret.updated {deleted:true}，vault.updated 原因 reset；通知列出用到这些密钥名的地方", () => {
    const s = withSecrets(["openai-key", "brave-key", "unused"]);
    record(s, K1, "passphrase");
    s.run("user", {
      type: "settings.update",
      payload: {
        patch: {
          providers: [{ provider: "openai", label: "我的 OpenAI", baseUrl: null, apiKeySecret: "openai-key" }],
          info: { searchSources: [{ id: "b", kind: "brave", label: "Brave", apiKeySecret: "brave-key", enabled: true }] },
        },
      },
    });
    const r = s.run("runtime", { type: "vault.reset", payload: { keyId: K2, mode: "default" } });
    const deleted = r.events.filter((e) => e.type === "secret.updated");
    expect(deleted).toHaveLength(3);
    expect(deleted.every((e) => (e.payload as { deleted: boolean }).deleted)).toBe(true);
    expect(s.state.secretNames()).toEqual([]);
    expect(s.state.platformState("vault")).toMatchObject({ mode: "default", keyId: K2, reason: "reset" });
    const n = s.state.find("notifications", { kind: "vault_reset" });
    expect(n).toHaveLength(1);
    expect(n[0]!.body).toContain("我的 OpenAI");
    expect(n[0]!.body).toContain("Brave");
    expect(n[0]!.body).toContain("unused");
  });
});

describe("vault.reset 和外部智能体条目", () => {
  it("用到被放弃的密钥的条目标为 needs_auth（写明原因）；订阅登录的 Claude、不用这些密钥的不动；重新录入、重新检测后回到 ready", () => {
    const s = new CoreSim();
    ensureBuiltin(s);
    enableDsh(s);
    enableClaude(s);
    record(s, K1, "passphrase");
    s.run("runtime", { type: "vault.reset", payload: { keyId: K2, mode: "default" } });
    const dsh = s.state.get("agentRuntimes", "rt:acp:deepseek-harness")!;
    expect(dsh.status).toMatchObject({ state: "needs_auth", models: ["DeepSeek V4"] });
    expect(dsh.status.message).toContain("deepseek");
    expect(s.state.get("agentRuntimes", "rt:claude")!.status.state).toBe("needs_auth");
    // Codex 不用密钥库
    expect(s.state.get("agentRuntimes", "rt:codex")!.status.state).not.toBe("needs_auth");
    // 没重新录入时检测报 ready 也不算：密钥库里没有这个密钥（启动时会检测所有启用的条目）
    s.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: "rt:acp:deepseek-harness", status: { ...dsh.status, state: "ready", message: null } } });
    expect(s.state.get("agentRuntimes", "rt:acp:deepseek-harness")!.status).toMatchObject({ state: "needs_auth", message: expect.stringContaining("密钥库里没有密钥「deepseek」") });
    // 检测出别的问题（没装好）照实记
    s.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: "rt:acp:deepseek-harness", status: { ...dsh.status, state: "error", message: "起不来" } } });
    expect(s.state.get("agentRuntimes", "rt:acp:deepseek-harness")!.status.state).toBe("error");
    // 重新录入密钥，再检测一次：照现有规则回到 ready
    s.run("user", { type: "secret.put", payload: { name: "deepseek", ciphertext: "c2", nonce: "n2" } });
    s.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: "rt:acp:deepseek-harness", status: { ...dsh.status, state: "ready", message: null } } });
    expect(s.state.get("agentRuntimes", "rt:acp:deepseek-harness")!.status.state).toBe("ready");
  });

  it("订阅登录的 Claude 条目不看 modelApi 的密钥", () => {
    const s = new CoreSim();
    ensureBuiltin(s);
    enableClaude(s);
    s.run("user", { type: "runtime.update", payload: { runtimeId: "rt:claude", claude: { auth: "subscription" } } } as never);
    const before = s.state.get("agentRuntimes", "rt:claude")!;
    record(s, K1, "passphrase");
    s.run("runtime", { type: "vault.reset", payload: { keyId: K2, mode: "default" } });
    expect(s.state.get("agentRuntimes", "rt:claude")!.status.state).toBe(before.status.state);
  });
});

describe("vault.record、vault.unlocked、vault.passphrase_failures", () => {
  it("record 沿用上一次的 rotatedAt", () => {
    const s = withSecrets(["A"]);
    record(s);
    s.run("runtime", { type: "vault.rekey", payload: { keyId: K2, mode: "default", secrets: [sec("A")] } });
    const rotatedAt = s.state.platformState("vault")!.rotatedAt;
    s.advance(1000);
    record(s, K2, "passphrase", "recovered");
    expect(s.state.platformState("vault")).toMatchObject({ mode: "passphrase", keyId: K2, reason: "recovered", rotatedAt });
  });

  it("unlocked：错满 5 次发 vault_unlock_failures 通知，少于 5 次不发", () => {
    const s = new CoreSim();
    const a = s.run("runtime", { type: "vault.unlocked", payload: { failedAttempts: 4 } });
    expect(a.events.map((e) => e.type)).toEqual(["vault.unlocked"]);
    s.run("runtime", { type: "vault.unlocked", payload: { failedAttempts: 5 } });
    expect(s.state.find("notifications", { kind: "vault_unlock_failures" })).toHaveLength(1);
  });

  it("passphrase_failures（已解锁时验口令连错 5 次）：发 vault_unlock_failures 通知，不发 vault.unlocked", () => {
    const s = new CoreSim();
    const r = s.run("runtime", { type: "vault.passphrase_failures", payload: { failedAttempts: 5 } });
    expect(r.events.map((e) => e.type)).not.toContain("vault.unlocked");
    const n = s.state.find("notifications", { kind: "vault_unlock_failures" });
    expect(n).toHaveLength(1);
    expect(n[0]!.title).toBe("验证口令错了 5 次");
  });
});
