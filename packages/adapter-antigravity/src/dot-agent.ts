// SPDX-License-Identifier: GPL-3.0-or-later
// Experimental helper only: Dot brains in OpenDots v1 remain restricted to `codex` and `claude`.

export const EXPERIMENTAL_DOT_AGENT_NAME = "opendots-dot";

/**
 * Render an `.agents/agents/opendots-dot.md` definition with `tools: []` for `--agent` isolation
 * tests and future Dot integration experiments. Not active for production Dot brains in v1.
 */
export function renderExperimentalDotAgentMarkdown(systemInstructions: string): string {
  return [
    "---",
    `name: ${EXPERIMENTAL_DOT_AGENT_NAME}`,
    "description: Minimal experimental Dot orchestrator with built-in tools disabled",
    "tools: []",
    "---",
    "",
    systemInstructions.trim(),
    "",
  ].join("\n");
}
