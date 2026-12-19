// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-A、D-358）：平台侧单次工具批准绑定。
// 每次批准严格绑定 bootNonce（重启失效）、agentId、代际、工具名、档位、沙箱状态和实际参数摘要；
// 重复响应、过期卡片、参数变更、跨代/重启后复用一律拒绝；无系统沙箱时禁止“本会话都允许”。
import { createHash, randomBytes } from "node:crypto";
import type { Preset, ToolName } from "@opendots/builtin-toolhost/protocol";

export type ApprovalErrorCode =
  | "not_found"
  | "expired"
  | "already_decided"
  | "not_approved"
  | "already_consumed"
  | "invalidated"
  | "mismatch"
  | "session_allow_forbidden";

export class ApprovalError extends Error {
  readonly code: ApprovalErrorCode;
  constructor(code: ApprovalErrorCode, message: string) {
    super(message);
    this.name = "ApprovalError";
    this.code = code;
  }
}

export interface ApprovalBindingInput {
  agentId: string;
  generation: number;
  tool: ToolName;
  preset: Preset;
  sandboxed: boolean;
  /** 系统沙箱策略变更后旧批准不能继续使用。 */
  policyDigest?: string;
  /** 经平台归一化后的实际调用参数（模型传进来的 arguments，不含外层 approved）。 */
  arguments: Record<string, unknown>;
}

export interface IssuedApproval {
  approvalId: string;
  bootNonce: string;
  fingerprint: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

export type ApprovalDecision = "allow_once" | "deny";

interface Entry {
  approvalId: string;
  bootNonce: string;
  agentId: string;
  generation: number;
  tool: ToolName;
  preset: Preset;
  sandboxed: boolean;
  policyDigest?: string;
  fingerprint: string;
  issuedAtMs: number;
  expiresAtMs: number;
  status: "pending" | "approved" | "denied" | "consumed" | "invalidated";
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => k !== "approved" && obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

/** 对工具名与归一化后的实际调用参数做 SHA-256 摘要，防止批准后偷换命令、目录或写入内容。 */
export function approvalFingerprint(tool: ToolName, args: Record<string, unknown>): string {
  return createHash("sha256").update(`${tool}\0${stableJson(args)}`).digest("hex");
}

export interface ApprovalBinderOptions {
  nowMs?: () => number;
  defaultTtlMs?: number;
  /** 测试可注入固定 nonce；默认每次进程启动随机生成，重启后旧批准自动作废。 */
  bootNonce?: string;
}

const DEFAULT_APPROVAL_TTL_MS = 30 * 60_000;

export class ApprovalBinder {
  readonly bootNonce: string;
  readonly #nowMs: () => number;
  readonly #defaultTtlMs: number;
  readonly #entries = new Map<string, Entry>();
  #seq = 0;

  constructor(opts: ApprovalBinderOptions = {}) {
    this.bootNonce = opts.bootNonce ?? randomBytes(16).toString("hex");
    this.#nowMs = opts.nowMs ?? (() => Date.now());
    this.#defaultTtlMs = opts.defaultTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
  }

  /** 为一次需要用户批准的工具调用签发待批记录。 */
  issue(spec: ApprovalBindingInput, opts: { ttlMs?: number; approvalId?: string } = {}): IssuedApproval {
    const now = this.#nowMs();
    const ttl = opts.ttlMs ?? this.#defaultTtlMs;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new ApprovalError("expired", "批准有效期必须大于 0");
    }
    const approvalId = opts.approvalId ?? `bap_${this.bootNonce.slice(0, 8)}_${++this.#seq}_${randomBytes(6).toString("hex")}`;
    if (this.#entries.has(approvalId)) {
      throw new ApprovalError("already_decided", `批准编号 ${approvalId} 已存在`);
    }
    const fingerprint = approvalFingerprint(spec.tool, spec.arguments);
    const entry: Entry = {
      approvalId,
      bootNonce: this.bootNonce,
      agentId: spec.agentId,
      generation: spec.generation,
      tool: spec.tool,
      preset: spec.preset,
      sandboxed: spec.sandboxed,
      policyDigest: spec.policyDigest,
      fingerprint,
      issuedAtMs: now,
      expiresAtMs: now + ttl,
      status: "pending",
    };
    this.#entries.set(approvalId, entry);
    return {
      approvalId,
      bootNonce: this.bootNonce,
      fingerprint,
      issuedAtMs: now,
      expiresAtMs: entry.expiresAtMs,
    };
  }

  /** 记录用户对某张批准卡的决定；重复响应、过期或已失效卡片一律拒绝。 */
  decide(approvalId: string, decision: ApprovalDecision | "allow_session", nowMs = this.#nowMs()): void {
    const entry = this.#entries.get(approvalId);
    if (!entry) throw new ApprovalError("not_found", `批准记录 ${approvalId} 不存在或属于重启前的会话`);
    if (entry.status === "invalidated") throw new ApprovalError("invalidated", "该批准已因会话切换或停止而失效");
    if (entry.status !== "pending") throw new ApprovalError("already_decided", `该批准已处理（${entry.status}），不能重复响应`);
    if (nowMs > entry.expiresAtMs) {
      entry.status = "invalidated";
      throw new ApprovalError("expired", "该批准卡片已过期");
    }
    if (decision === "allow_session") {
      throw new ApprovalError(
        "session_allow_forbidden",
        entry.sandboxed ? "单次批准绑定器不直接接受会话级放行" : "没有系统沙箱时不能使用“本会话都允许”",
      );
    }
    entry.status = decision === "allow_once" ? "approved" : "denied";
  }

  /**
   * 原子核验并消费一次批准：只要 Agent、代际、工具、档位、沙箱状态或实际参数有一处不匹配，直接拒绝。
   * 消费成功后状态变为 consumed，不能再次复用。
   */
  consume(check: ApprovalBindingInput & { approvalId: string; bootNonce?: string }, nowMs = this.#nowMs()): void {
    if (check.bootNonce !== undefined && check.bootNonce !== this.bootNonce) {
      throw new ApprovalError("invalidated", "该批准来自重启前的平台实例，已失效");
    }
    const entry = this.#entries.get(check.approvalId);
    if (!entry) throw new ApprovalError("not_found", `批准记录 ${check.approvalId} 不存在或已失效`);
    if (entry.bootNonce !== this.bootNonce) throw new ApprovalError("invalidated", "该批准来自重启前的平台实例，已失效");
    if (entry.status === "consumed") throw new ApprovalError("already_consumed", "该批准已被使用，不能重复套用");
    if (entry.status === "invalidated") throw new ApprovalError("invalidated", "该批准已失效");
    if (entry.status !== "approved") throw new ApprovalError("not_approved", `该批准状态为 ${entry.status}，不能执行`);
    if (nowMs > entry.expiresAtMs) {
      entry.status = "invalidated";
      throw new ApprovalError("expired", "该批准已过期");
    }
    const actualFp = approvalFingerprint(check.tool, check.arguments);
    if (
      entry.agentId !== check.agentId ||
      entry.generation !== check.generation ||
      entry.tool !== check.tool ||
      entry.preset !== check.preset ||
      entry.sandboxed !== check.sandboxed ||
      entry.policyDigest !== check.policyDigest ||
      entry.fingerprint !== actualFp
    ) {
      throw new ApprovalError("mismatch", "工具调用目标、档位、沙箱状态或参数与已批准内容不一致，必须重新批准");
    }
    entry.status = "consumed";
  }

  /** 会话换代、停止或失败时作废该代全部未消费批准。 */
  invalidateGeneration(agentId: string, generation: number): number {
    let count = 0;
    for (const entry of this.#entries.values()) {
      if (entry.agentId === agentId && entry.generation === generation && (entry.status === "pending" || entry.status === "approved")) {
        entry.status = "invalidated";
        count++;
      }
    }
    return count;
  }

  /** 作废指定 Agent 的全部未消费批准。 */
  invalidateAgent(agentId: string): number {
    let count = 0;
    for (const entry of this.#entries.values()) {
      if (entry.agentId === agentId && (entry.status === "pending" || entry.status === "approved")) {
        entry.status = "invalidated";
        count++;
      }
    }
    return count;
  }

  statusOf(approvalId: string): Entry["status"] | null {
    return this.#entries.get(approvalId)?.status ?? null;
  }
}
