// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，设置 → 密钥库（m5-spec 第 9 节、11.2）：模式、第 9.12 节的表、四个按钮各一个对话框、
// 轮换以后列出"还没到服务商那里换的密钥"、上次启动的口令错误次数、Node 不支持 Argon2 时按钮置灰写原因。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { planCacheOps } from "./api/cacheUpdates.ts";
import { ApiRequestError, createApiClient } from "./api/client.ts";
import { qk } from "./api/keys.ts";
import { vaultCalls, vaultRetryOf } from "./api/vault.ts";
import type { VaultInfo } from "./api/vault.ts";
import {
  VAULT_HONEST,
  actionText,
  argon2Text,
  kdfText,
  lastAttemptsText,
  newPassphraseOk,
  newPassphraseProblem,
  passphraseErrorText,
  passphraseProblem,
  resetConfirmText,
  vaultActionState,
  vaultText,
  enableReplaceText,
  rotateLeakText,
  RENAME_PENDING_REASON,
} from "./pages/settings/vault.ts";
import { VaultSettings } from "./pages/settings/VaultSettings.tsx";
import { passVault as passMode, stored, vaultInfo } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

describe("口令的要求（9.4，和服务端一样算）", () => {
  it("至少 12 个码点、不能全是同一个字符、最多 1024 字节", () => {
    expect(passphraseProblem("short")).toContain("至少 12 个字符");
    expect(passphraseProblem("aaaaaaaaaaaaaaaa")).toBe("口令不能全是同一个字符");
    expect(passphraseProblem("这是十二个汉字组成的一句话")).toBeNull();
    // 按码点算：表情符号一个算一个
    expect(passphraseProblem("🐱🐱🐱🐱🐱🐱🐱🐱🐱🐱🐱🐶")).toBeNull();
    expect(passphraseProblem("长".repeat(400))).toContain("1024 字节");
    expect(passphraseProblem("correct horse battery staple")).toBeNull();
  });

  it("输两遍：没输时不报错，两遍不一样、第二遍没输都写出来", () => {
    expect(newPassphraseProblem("", "")).toBeNull();
    expect(newPassphraseOk("", "")).toBe(false);
    expect(newPassphraseProblem("correct horse battery staple", "")).toBe("再输一遍新口令");
    expect(newPassphraseProblem("correct horse battery staple", "correct horse battery stapl")).toBe("两遍不一样");
    expect(newPassphraseOk("correct horse battery staple", "correct horse battery staple")).toBe(true);
  });
});

describe("四个按钮能不能点", () => {
  it("默认模式：能切到口令模式、能轮换；改口令、切回默认置灰写原因", () => {
    const v = vaultInfo();
    expect(vaultActionState(v, "enable")).toEqual({ enabled: true, reason: null });
    expect(vaultActionState(v, "rotate")).toEqual({ enabled: true, reason: null });
    expect(vaultActionState(v, "change").reason).toBe("现在是默认模式，没有口令");
    expect(vaultActionState(v, "disable").enabled).toBe(false);
  });

  it("口令模式：能改口令、切回默认、轮换；不能再切到口令模式", () => {
    const v = passMode();
    expect(vaultActionState(v, "enable").reason).toBe("已经是口令模式");
    for (const a of ["change", "disable", "rotate"] as const) expect(vaultActionState(v, a).enabled).toBe(true);
  });

  it("Node 不支持 Argon2：要算口令的都置灰，原因写换官方的 Node；默认模式下轮换不用口令照样能点", () => {
    const v = vaultInfo({ argon2Supported: false });
    expect(vaultActionState(v, "enable").reason).toContain("不支持 Argon2");
    expect(vaultActionState(v, "enable").reason).toContain("Node 官方的安装包");
    expect(vaultActionState(v, "rotate").enabled).toBe(true);
    // 默认模式下改口令、切回默认：说没有口令，不说 Argon2
    expect(vaultActionState(v, "change").reason).toBe("现在是默认模式，没有口令");
    expect(argon2Text(false)).toContain("用不了");
  });

  it("锁定、正在切换、有解不开的密钥：置灰，写下一步", () => {
    expect(vaultActionState(passMode({ state: "locked" }), "change").reason).toBe("已锁定：先输入口令解锁");
    expect(vaultActionState(vaultInfo({ state: "busy" }), "rotate").reason).toContain("稍后再试");
    const bad = vaultInfo({ undecryptable: ["OLD_KEY"] });
    expect(vaultActionState(bad, "rotate").reason).toContain("删掉或重新录入");
    expect(vaultActionState(bad, "enable").enabled).toBe(false);
  });

  it("锁定时先说模式（审查 F-10）：切到口令模式写“已经是口令模式”，不写“先解锁”；能做的才写先解锁", () => {
    const locked = passMode({ state: "locked" });
    expect(vaultActionState(locked, "enable").reason).toBe("已经是口令模式");
    for (const a of ["change", "disable", "rotate"] as const) expect(vaultActionState(locked, a).reason).toBe("已锁定：先输入口令解锁");
    // 正在切换时：默认模式下改口令照样说没有口令
    expect(vaultActionState(vaultInfo({ state: "busy" }), "change").reason).toBe("现在是默认模式，没有口令");
  });

  it("主密钥文件上次没换成（审查 F-07）：能做的三个都置灰，原因写重启以后才能再切换", () => {
    const v = vaultInfo({ renamePending: true });
    expect(vaultActionState(v, "enable")).toEqual({ enabled: false, reason: RENAME_PENDING_REASON });
    expect(vaultActionState(v, "rotate")).toEqual({ enabled: false, reason: RENAME_PENDING_REASON });
    expect(RENAME_PENDING_REASON).toContain("重启 OpenDots");
    const p = passMode({ renamePending: true });
    for (const a of ["change", "disable", "rotate"] as const) expect(vaultActionState(p, a)).toEqual({ enabled: false, reason: RENAME_PENDING_REASON });
  });
});

describe("口令错、要等的提示（9.10）", () => {
  it("403 wrong_passphrase 写错了几次；带等待时间的写几秒后再试", () => {
    const wrong = new ApiRequestError(403, "wrong_passphrase", "口令不对", { failedAttempts: 2, retryAfterMs: 0 });
    expect(passphraseErrorText(wrong)).toBe("口令不对（已经错了 2 次），再试一次");
    const wait = new ApiRequestError(403, "wrong_passphrase", "口令不对", { failedAttempts: 4, retryAfterMs: 2000 });
    expect(passphraseErrorText(wait)).toBe("口令不对（已经错了 4 次），2 秒后才能再试");
    const busy = new ApiRequestError(429, "busy", "口令错了 5 次，4 秒后再试", { retryAfterMs: 3500, failedAttempts: 5 });
    expect(vaultRetryOf(busy)).toEqual({ failedAttempts: 5, retryAfterMs: 3500 });
    expect(passphraseErrorText(busy)).toBe("口令错了 5 次，4 秒后再试");
    expect(passphraseErrorText(new ApiRequestError(429, "busy", "正在核对口令，稍后再试", { retryAfterMs: 1000 }))).toBe("正在核对口令，稍后再试");
    // 别的错误照服务端的说法
    expect(passphraseErrorText(new ApiRequestError(409, "conflict", "已经是口令模式"))).toBe("已经是口令模式");
    expect(vaultRetryOf(new ApiRequestError(409, "conflict", "x"))).toBeNull();
  });

  it("参数、次数、确认文字", () => {
    expect(kdfText({ alg: "argon2id", memoryKiB: 65536, passes: 3, parallelism: 4 })).toBe("Argon2id，64 MiB 内存、3 遍、并行 4");
    expect(lastAttemptsText(null)).toBeNull();
    expect(lastAttemptsText(0)).toBe("上次启动时口令一次就对了");
    expect(lastAttemptsText(6)).toBe("上次启动时有 6 次口令错误");
    expect(resetConfirmText(3)).toBe("放弃 3 个密钥");
  });
});

describe("请求：都不是命令，不带 commandId", () => {
  function recorder() {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ keyId: "k", vault: vaultInfo() }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    return { calls, api: createApiClient({ fetch }) };
  }

  it("改口令走 PUT，切到口令模式带 acknowledgeLoss，默认模式轮换不带口令", async () => {
    const { calls, api } = recorder();
    await vaultCalls.change(api, "old passphrase 1", "new passphrase 22");
    await vaultCalls.enable(api, "new passphrase 22");
    await vaultCalls.rotate(api);
    await vaultCalls.rotate(api, "new passphrase 22");
    await vaultCalls.disable(api, "new passphrase 22");
    expect(calls).toEqual([
      { url: "/api/v1/vault/passphrase", method: "PUT", body: { current: "old passphrase 1", next: "new passphrase 22" } },
      { url: "/api/v1/vault/passphrase", method: "POST", body: { passphrase: "new passphrase 22", acknowledgeLoss: true } },
      { url: "/api/v1/vault/rotate", method: "POST", body: {} },
      { url: "/api/v1/vault/rotate", method: "POST", body: { current: "new passphrase 22" } },
      { url: "/api/v1/vault/passphrase/disable", method: "POST", body: { current: "new passphrase 22" } },
    ]);
  });

  it("vault.updated、vault.unlocked 让密钥库和 GET /system 重拉", () => {
    const ev = stored({ type: "vault.updated", payload: { mode: "passphrase", keyId: "k", reason: "rotate", changedAt: "t", rotatedAt: "t" } });
    expect(planCacheOps(ev)).toEqual([
      { op: "invalidate", key: qk.vault() },
      { op: "invalidate", key: qk.system() },
    ]);
  });
});

describe("设置 → 密钥库", () => {
  const render = (v: VaultInfo) => ssr((qc) => qc.setQueryData(qk.vault(), v))(createElement(VaultSettings));

  it("默认模式：写明主密钥以明文存放、四个按钮、第 9.12 节的表", () => {
    const out = render(vaultInfo());
    expect(out).toContain("默认模式");
    expect(out).toContain("主密钥以明文存在 /home/u/.config/opendots/master.key");
    for (const a of ["enable", "change", "disable", "rotate"] as const) expect(out).toContain(`>${actionText[a].label}</button>`);
    expect(out).toContain("现在是默认模式，没有口令");
    for (const [k] of VAULT_HONEST) expect(out).toContain(k);
    expect(out).toContain(vaultText.lead);
    // 不出现原始编号
    expect(out).not.toContain("0123456789abcdef");
  });

  it("切回默认模式以后，不再显示上次启动的口令错误次数（审查 F-10：默认模式启动不用输口令）", () => {
    const out = render(vaultInfo({ lastUnlockFailedAttempts: 3 }));
    expect(out).not.toContain("口令错误");
    expect(out).not.toContain("上次启动时");
  });

  it("口令模式：参数、上次启动的口令错误次数、离线猜的说明、还没换的密钥", () => {
    const out = render(passMode({ lastUnlockFailedAttempts: 2, notReplaced: ["OPENAI_KEY", "TAVILY_KEY"] }));
    expect(out).toContain("口令模式");
    expect(out).toContain("Argon2id，64 MiB 内存、3 遍、并行 4");
    expect(out).toContain("上次启动时有 2 次口令错误");
    expect(out).toContain(vaultText.offline);
    expect(out).toContain(vaultText.notReplacedTitle);
    expect(out).toContain("<code>OPENAI_KEY</code>");
    expect(out).toContain("<code>TAVILY_KEY</code>");
  });

  it("还没换的密钥和已换的一起列，已换的标“已换”；两样都没有时不出这一节（审查 F-05）", () => {
    const out = render(passMode({ notReplaced: ["OPENAI_KEY"], replaced: ["TAVILY_KEY"] }));
    expect(out).toContain(vaultText.notReplacedTitle);
    expect(out).toContain("更新过的标“已换”");
    expect(out).toMatch(/<li class="is-replaced"><code>TAVILY_KEY<\/code> <span class="tag">已换<\/span><\/li>/);
    expect(out).not.toMatch(/<code>OPENAI_KEY<\/code> <span class="tag">/);
    const allDone = render(passMode({ notReplaced: [], replaced: ["TAVILY_KEY"] }));
    expect(allDone).toContain("已换");
    expect(render(passMode({ notReplaced: [], replaced: [] }))).not.toContain(vaultText.notReplacedTitle);
  });

  it("轮换对话框不承诺默认模式下会列清单；切到口令模式的对话框提醒会列出现有的密钥（审查 F-05）", () => {
    const def = rotateLeakText(vaultInfo());
    expect(def).not.toContain("会列出");
    expect(def).toContain("新的主密钥照样以明文存在 /home/u/.config/opendots/master.key");
    expect(def).toContain("要彻底，就到服务商那里换成新的密钥");
    expect(rotateLeakText(passMode())).toContain("照旧列在“还没到服务商那里换的密钥”里");
    expect(enableReplaceText(3)).toContain("现有的 3 个密钥会列在“还没到服务商那里换的密钥”里");
    expect(enableReplaceText(0)).toBeNull();
  });

  it("Node 不支持 Argon2：切到口令模式的按钮置灰、写原因", () => {
    const out = render(vaultInfo({ argon2Supported: false }));
    const enableRow = out.split('<div class="set-row">').find((r) => r.includes(`>${actionText.enable.label}</div>`)) ?? "";
    expect(enableRow).toContain("Node 官方的安装包");
    expect(enableRow).toMatch(/<button[^>]*disabled=""[^>]*>切到口令模式<\/button>/);
  });

  it("启动时的提示、主密钥文件没换成、有解不开的密钥", () => {
    const out = render(vaultInfo({ notice: "上次的切换没有完成：口令和模式都还是原来的", renamePending: true, undecryptable: ["OLD"] }));
    expect(out).toContain("上次的切换没有完成");
    expect(out).toContain("下次启动时会再换一次文件");
    expect(out).toContain("要再切换，先重启 OpenDots");
    expect(out).toContain("杀毒软件");
    // 四个按钮都置灰（默认模式下改口令、切回默认本来就灰）
    expect(out.match(/<button[^>]*disabled=""[^>]*>/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(out).toContain("这些密钥用现在的主密钥解不开：OLD");
  });
});
