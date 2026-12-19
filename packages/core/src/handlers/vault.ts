// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库（m5-spec 第 9 节）：轮换主密钥（vault.rekey）、忘了口令重置（vault.reset）、记下模式（vault.record）、解锁（vault.unlocked）、
// 已解锁时验口令连错（vault.passphrase_failures）。
// 都是平台内部的命令（actor=runtime），不进 HTTP 的命令路由。
import type { AgentRuntime, Settings } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { notify, reject } from "./helpers.ts";

type H = Pick<HandlerMap, "vault.rekey" | "vault.reset" | "vault.record" | "vault.unlocked" | "vault.passphrase_failures">;

const KEY_ID = /^[0-9a-f]{32}$/;
/** 错满几次在解锁时发通知（9.10）。 */
const UNLOCK_FAILURE_ALERT = 5;

function internalOnly(actor: string): void {
  if (actor !== "runtime") reject("forbidden", "密钥库的命令只由平台内部提交");
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== a.length || sb.size !== b.length) return false;
  return b.every((x) => sa.has(x));
}

/** 哪些地方用到了这些密钥名（9.11 的通知）：模型提供方、信息搜集设置、外部智能体条目、Dot 的模型。 */
export function secretReferences(d: Draft, names: readonly string[]): string[] {
  const wanted = new Set(names);
  const out: string[] = [];
  const hit = (name: string | null | undefined, where: string) => {
    if (name && wanted.has(name)) out.push(`${where}（${name}）`);
  };
  const s: Settings = d.settings();
  for (const p of s.providers) hit(p.apiKeySecret, `模型提供方「${p.label}」`);
  hit(s.info.model?.apiKeySecret, "信息搜集的模型");
  for (const src of s.info.searchSources) hit(src.apiKeySecret, `信息搜集的搜索来源「${src.label}」`);
  for (const m of s.info.mcpServers) hit(m.tokenSecret, `信息搜集的远程 MCP「${m.label}」`);
  for (const rt of d.find("agentRuntimes", {})) {
    hit(rt.modelApi?.secretName, `外部智能体条目「${rt.name}」`);
    hit(rt.builtin?.model?.apiKeySecret, `轻量助手条目「${rt.name}」`);
    for (const [env, name] of Object.entries(rt.launch?.secretEnv ?? {})) hit(name, `外部智能体条目「${rt.name}」的环境变量 ${env}`);
  }
  for (const dot of d.find("dots", {})) if (!dot.archivedAt) hit(dot.model?.apiKeySecret, `Dot「${dot.name}」的模型`);
  return out;
}

/**
 * 外部智能体条目要用的密钥名：API 密钥模式的模型接口（订阅登录的 Claude 不看 modelApi 的密钥），加上 launch.secretEnv 里的。
 */
export function runtimeSecretNames(rt: AgentRuntime): string[] {
  const out: string[] = [];
  const api = rt.modelApi?.secretName;
  if (api && !(rt.kind === "claude" && rt.claude?.auth === "subscription") && !(rt.kind === "antigravity" && rt.antigravity?.auth === "oauth")) {
    out.push(api);
  }
  const builtinKey = rt.builtin?.model?.apiKeySecret;
  if (builtinKey && !out.includes(builtinKey)) out.push(builtinKey);
  for (const n of Object.values(rt.launch?.secretEnv ?? {})) if (n && !out.includes(n)) out.push(n);
  return out;
}

/** 条目要用、密钥库里却没有的第一个密钥名；都在返回 null（9.11"缺密钥的条目进 needs_auth"）。 */
export function missingRuntimeSecret(rt: AgentRuntime, present: readonly string[]): string | null {
  const have = new Set(present);
  return runtimeSecretNames(rt).find((n) => !have.has(n)) ?? null;
}

/**
 * 用到被放弃的密钥的外部智能体条目标为 needs_auth（9.11"条目进 needs_auth"），照 m4-spec 9.2 第 7 条的做法只改状态和说明。
 * 之后的检测也不会把它报成 ready（runtime.probe_result 看密钥在不在，runtime.ts）；重新录入密钥、重新检测后回到 ready。
 */
function markRuntimesNeedAuth(d: Draft, names: readonly string[]): void {
  const dropped = new Set(names);
  for (const rt of d.find("agentRuntimes", {})) {
    if (rt.status.state === "needs_auth") continue;
    const name = runtimeSecretNames(rt).find((n) => dropped.has(n));
    if (!name) continue;
    d.put("agentRuntimes", {
      ...rt,
      status: { ...rt.status, state: "needs_auth", message: `密钥「${name}」在忘了口令重置时放弃了：重新录入后点"重新检测"` },
      updatedAt: d.now,
    });
  }
}

export const vaultHandlers: H = {
  /**
   * 轮换（9.7 第 3 步）：密钥名的集合必须和库里一模一样（中途有人加删密钥就拒绝，整个重来），
   * 然后在同一个事务里发出每个密钥一条 secret.updated（新密文）和一条 vault.updated。
   */
  "vault.rekey"(d, cmd) {
    internalOnly(cmd.actor);
    const p = cmd.body.payload;
    if (!KEY_ID.test(p.keyId)) reject("bad_request", "主密钥编号的格式不对");
    const prev = d.platformState("vault");
    if (!prev?.keyId) reject("invalid_state", "库里还没记下主密钥编号，不能轮换");
    if (prev.keyId === p.keyId) reject("conflict", "新主密钥和现在的是同一把");
    const names = p.secrets.map((x) => x.name);
    if (!sameSet(d.secretNames(), names)) reject("conflict", "轮换途中密钥有增删，整个重来");
    for (const x of p.secrets) d.emit({ type: "secret.updated", payload: { name: x.name, deleted: false, ciphertext: x.ciphertext, nonce: x.nonce } });
    const reason = prev.mode === "default" && p.mode === "passphrase" ? "enable_passphrase" : "rotate";
    d.emit({ type: "vault.updated", payload: { mode: p.mode, keyId: p.keyId, reason, changedAt: d.now, rotatedAt: d.now } });
    d.result = { keyId: p.keyId, secrets: names.length, reason };
  },

  /** 忘了口令（9.11）：放弃所有密钥，换新的 keyId 和模式；收件箱发一条通知，列出用到这些密钥名的地方。 */
  "vault.reset"(d, cmd) {
    internalOnly(cmd.actor);
    const p = cmd.body.payload;
    if (!KEY_ID.test(p.keyId)) reject("bad_request", "主密钥编号的格式不对");
    const names = [...d.secretNames()].sort();
    for (const name of names) d.emit({ type: "secret.updated", payload: { name, deleted: true, ciphertext: null, nonce: null } });
    d.emit({ type: "vault.updated", payload: { mode: p.mode, keyId: p.keyId, reason: "reset", changedAt: d.now, rotatedAt: d.now } });
    const refs = secretReferences(d, names);
    markRuntimesNeedAuth(d, names);
    const body =
      names.length === 0
        ? "密钥库已经重置，原来没有保存任何密钥。"
        : `放弃了 ${names.length} 个密钥：${names.join("、")}。` +
          (refs.length > 0 ? `用到它们的地方要重新录入：${refs.join("；")}。` : "没有设置或条目用到它们。") +
          "旧密文留在事件里，永远解不开。";
    notify(d, "vault_reset", "密钥库已重置，已保存的密钥都放弃了", body);
    d.result = { keyId: p.keyId, deleted: names };
  },

  /** 记下（或补记）模式和 keyId（9.6、9.7、9.8）。rotatedAt 沿用上一次的。 */
  "vault.record"(d, cmd) {
    internalOnly(cmd.actor);
    const p = cmd.body.payload;
    if (p.keyId !== null && !KEY_ID.test(p.keyId)) reject("bad_request", "主密钥编号的格式不对");
    const prev = d.platformState("vault");
    d.emit({ type: "vault.updated", payload: { mode: p.mode, keyId: p.keyId, reason: p.reason, changedAt: d.now, rotatedAt: prev?.rotatedAt ?? null } });
    d.result = { keyId: p.keyId, mode: p.mode };
  },

  /** 解锁成功（9.10）：记下这次启动时口令错了几次；错满 5 次的发一条通知（锁定时提交不了命令，解锁时才发）。 */
  "vault.unlocked"(d, cmd) {
    internalOnly(cmd.actor);
    const n = cmd.body.payload.failedAttempts;
    d.emit({ type: "vault.unlocked", payload: { failedAttempts: n } });
    if (n >= UNLOCK_FAILURE_ALERT) {
      notify(d, "vault_unlock_failures", `解锁前口令错了 ${n} 次`, `这次启动后，解锁之前有 ${n} 次口令错误。如果不是你输错的，可能有人在试你的口令。`);
    }
    d.result = { failedAttempts: n };
  },

  /**
   * 已解锁时，改口令、切回默认、口令模式下轮换验现在的口令连错满 5 次（9.7 最后一段、9.10）：解锁以后能直接提交命令，马上发通知。
   * 和解锁前的错误共用一种通知；不发 vault.unlocked 事件（设置页的"上次启动时有 N 次口令错误"只算解锁前的）。
   */
  "vault.passphrase_failures"(d, cmd) {
    internalOnly(cmd.actor);
    const n = cmd.body.payload.failedAttempts;
    notify(
      d,
      "vault_unlock_failures",
      `验证口令错了 ${n} 次`,
      `解锁以后，改口令、切回默认或轮换主密钥时，现在的口令连续错了 ${n} 次。如果不是你输错的，可能有人在用你没锁屏的浏览器试你的口令。`,
    );
    d.result = { failedAttempts: n };
  },
};
