// SPDX-License-Identifier: GPL-3.0-or-later
import type { AgentPreset, AntigravityAuth } from "@opendots/contracts";

export interface AntigravitySettingsInput {
  preset: AgentPreset;
  auth: AntigravityAuth;
  useModelProxy: boolean;
  sandboxEnabled: boolean;
  denyRead: string[];
}

export interface AntigravitySettingsJson {
  agentMode: "default" | "accept-edits" | "auto" | "plan" | "proceed-in-sandbox";
  toolPermission: "strict" | "request-review" | "always-proceed";
  allowNonWorkspaceAccess: boolean;
  enableTerminalSandbox: boolean;
  queuedMessages: "queue" | "send-immediately";
  excludedPaths: string[];
  permissions: {
    allow: string[];
    deny: string[];
  };
  modelProvider?: "gemini";
}

/**
 * Build isolated `settings.json` content for `agy acp`.
 * Restricted presets always use `toolPermission: "strict"` and `agentMode: "default"`
 * so OpenDots' own `policy.ts` deterministically evaluates every tool invocation.
 */
export function buildAntigravitySettings(input: AntigravitySettingsInput): AntigravitySettingsJson {
  const fullAccess = input.preset === "full_access";
  const settings: AntigravitySettingsJson = {
    agentMode: fullAccess ? "proceed-in-sandbox" : "default",
    toolPermission: fullAccess ? "always-proceed" : "strict",
    allowNonWorkspaceAccess: fullAccess,
    enableTerminalSandbox: !fullAccess && input.sandboxEnabled,
    queuedMessages: "queue",
    excludedPaths: [...input.denyRead],
    permissions: fullAccess ? { allow: ["*"], deny: [] } : { allow: [], deny: [] },
  };
  if (input.auth === "api_key" || input.useModelProxy) {
    settings.modelProvider = "gemini";
  }
  return settings;
}
