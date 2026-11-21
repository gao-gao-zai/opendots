// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadStartParams } from "../gen/stable/v2/index.ts";

// Cheapest/fastest model per model/list on 2026-11-15 ("Fast and affordable model for easier tasks").
export const MODEL = "gpt-6-luna";
export const EFFORT = "low"; // lowest effort that model/list reports for this model

export function threadParams(extra: Partial<ThreadStartParams> = {}): ThreadStartParams {
  const cwd = mkdtempSync(join(tmpdir(), "opendots-codex-spike-"));
  return {
    model: MODEL,
    cwd,
    approvalPolicy: "never", // never ask; commands outside the sandbox fail instead of prompting
    sandbox: "workspace-write", // write access only to cwd (a fresh tmp dir); no danger-full-access
    config: { model_reasoning_effort: EFFORT },
    ...extra,
  };
}
