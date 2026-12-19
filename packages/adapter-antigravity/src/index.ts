// SPDX-License-Identifier: GPL-3.0-or-later
import type { RuntimeKind } from "@opendots/contracts";

export const ANTIGRAVITY_DRIVER_KIND: RuntimeKind = "antigravity";

export { ANTIGRAVITY_BINARY_NAME, ANTIGRAVITY_TESTED_VERSION, AntigravityBinaryNotFoundError, antigravityVersionMessage, resolveAgyBinary } from "./binary.ts";
export { createAntigravityDriver, type AntigravityDriverDeps } from "./driver.ts";
export { EXPERIMENTAL_DOT_AGENT_NAME, renderExperimentalDotAgentMarkdown } from "./dot-agent.ts";
export { AntigravityOpenError, detectAgentExecutorError, type DetectedExecutorError } from "./errors.ts";
export { planAntigravityLaunch, type AntigravityLaunchOptions, type AntigravityLaunchPlan } from "./launch.ts";
export {
  evaluateAntigravityPermission,
  filterSingleUseOptions,
  isDotGitPath,
  isInsideDir,
  pickAllowOnceOption,
  pickRejectOnceOption,
  resolveCanonicalPath,
  type PermissionOptionInput,
  type PermissionPolicyContext,
  type PolicyDecision,
} from "./policy.ts";
export { probeAntigravityRuntime, type AntigravityProbeDeps, type SandboxTestResult } from "./probe.ts";
export { AntigravitySession, describeAntigravityOpenError, type AntigravityOpenParams, type AntigravitySessionOptions } from "./session.ts";
export { buildAntigravitySettings, type AntigravitySettingsInput, type AntigravitySettingsJson } from "./settings.ts";
export { antigravityToolShape, extractPromptUsageEvent, parseAntigravityMcpName } from "./translate.ts";
