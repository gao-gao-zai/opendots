// SPDX-License-Identifier: GPL-3.0-or-later
import type { TurnFailureKind } from "@opendots/contracts";
import { classifyError } from "@opendots/adapter-acp";

export class AntigravityOpenError extends Error {
  readonly stderrTail: string;

  constructor(message: string, stderrTail = "") {
    super(message);
    this.name = "AntigravityOpenError";
    this.stderrTail = stderrTail;
  }
}

const EXECUTOR_ERROR_PREFIXES = [
  "⚠ agent executor error:",
  "⚠ failed to construct executor:",
];

const AUTH_ERROR_RE = /\b401\b|UNAUTHENTICATED|unauthorized|invalid api key|authentication required|credentials/i;
const RATE_LIMIT_RE = /\b429\b|RESOURCE_EXHAUSTED|rate[\s_-]*limit/i;

export interface DetectedExecutorError {
  message: string;
  kind: TurnFailureKind;
  isAuthError: boolean;
  isRateLimit: boolean;
}

/**
 * Inspect streamed assistant text for Antigravity's error chunks.
 * `agy acp` reports HTTP 401/429 and executor failures as `agent_message_chunk`
 * followed by `stopReason: "end_turn"`, which must fail the turn rather than succeed silently.
 */
export function detectAgentExecutorError(text: string): DetectedExecutorError | null {
  const lower = text.toLowerCase();
  const matched = EXECUTOR_ERROR_PREFIXES.some((p) => lower.includes(p.toLowerCase()));
  if (!matched) return null;

  const isAuthError = AUTH_ERROR_RE.test(text);
  const isRateLimit = RATE_LIMIT_RE.test(text);
  const kind: TurnFailureKind = isAuthError ? "other" : classifyError(text);
  return {
    message: text.trim(),
    kind,
    isAuthError,
    isRateLimit,
  };
}
