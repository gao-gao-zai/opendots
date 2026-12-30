// SPDX-License-Identifier: GPL-3.0-or-later
import { ClaudeQuotaSample, CodexQuotaSample, type AccountQuotaSample } from "@opendots/contracts";

type Scope = { sessionId: string; brainGeneration: number; runtimeUpdatedAt: string | null; loginGeneration: string | null };
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Only same-session, same-generation, same-runtime observations may retain another Claude window.
 * Legacy Agent raw has no scope and is deliberately never accumulated. Scope contains platform IDs only.
 */
export function dotQuotaRaw(kind: "codex" | "claude", sample: AccountQuotaSample | null | undefined, previous: unknown, scope: Scope, at: string) {
  if (sample == null) return null;
  if (kind === "codex") {
    const parsed = CodexQuotaSample.safeParse(sample);
    return parsed.success ? parsed.data : null;
  }
  const parsed = ClaudeQuotaSample.safeParse(sample);
  if (!parsed.success) return null;
  const latest = parsed.data;
  const windows: (typeof latest & { at: string })[] = [];
  const oldScope = record(previous) && record(previous.dotObservationScope) ? previous.dotObservationScope : null;
  if (oldScope && Object.entries(scope).every(([key, value]) => oldScope[key] === value) && record(previous) && Array.isArray(previous.windows)) {
    for (const w of previous.windows.slice(-16)) {
      if (!record(w) || typeof w.at !== "string" || !Number.isFinite(Date.parse(w.at)) || w.at > at) continue;
      const old = ClaudeQuotaSample.safeParse(w);
      if (old.success && old.data.rateLimitType && old.data.rateLimitType !== latest.rateLimitType) windows.push({ ...old.data, at: w.at });
    }
  }
  windows.push({ ...latest, at });
  return { ...latest, windows: windows.slice(-16), dotObservationScope: { ...scope } };
}
