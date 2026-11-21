// SPDX-License-Identifier: GPL-3.0-or-later
// Compile-time probes for the generated bindings (checked by `npm run typecheck`, never run).
import type { ReasoningEffort } from "../gen/stable/index.ts"; // lives in the root namespace, not v2/
import type { CodexErrorInfo, ThreadCompactStartParams, UserInput } from "../gen/stable/v2/index.ts";

// 1. CodexErrorInfo contains `string | { [key: string]: unknown }`, so any string/object is accepted:
//    the literal members give no exhaustiveness checking.
export const anyErr: CodexErrorInfo = "definitely-not-a-real-code";
// 2. ReasoningEffort is just `string`; valid values come only from model/list at runtime.
export const effort: ReasoningEffort = "whatever";
// 3. thread/compact/start has no field for custom instructions; extra fields need a cast.
// @ts-expect-error -- `instructions` is not part of ThreadCompactStartParams
export const compact: ThreadCompactStartParams = { threadId: "t", instructions: "x" };
// 4. The text variant of UserInput requires the snake_case `text_elements` array.
// @ts-expect-error -- missing text_elements
export const input: UserInput = { type: "text", text: "hi" };
