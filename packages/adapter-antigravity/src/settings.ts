// SPDX-License-Identifier: GPL-3.0-or-later
import type { AgentPreset, AntigravityAuth } from "@opendots/contracts";

export interface AntigravitySettingsInput {
  preset: AgentPreset;
  auth: AntigravityAuth;
  sandboxEnabled: boolean;
  denyRead: string[];
}

export interface AntigravitySettingsJson {
  agentMode: "" | "default" | "accept-edits" | "auto" | "plan";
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
 * Restricted presets use `toolPermission: "strict"` and `agentMode: "default"`
 * so OpenDots can evaluate the ACP permission requests.
 */
export function buildAntigravitySettings(input: AntigravitySettingsInput): AntigravitySettingsJson {
  const fullAccess = input.preset === "full_access";
  const settings: AntigravitySettingsJson = {
    agentMode: fullAccess ? "" : "default",
    toolPermission: fullAccess ? "always-proceed" : "strict",
    allowNonWorkspaceAccess: fullAccess,
    enableTerminalSandbox: !fullAccess && input.sandboxEnabled,
    queuedMessages: "queue",
    excludedPaths: [...input.denyRead],
    permissions: { allow: [], deny: [] },
  };
  if (input.auth === "api_key") {
    settings.modelProvider = "gemini";
  }
  return settings;
}
