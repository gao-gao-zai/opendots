// SPDX-License-Identifier: MIT
// Pure compatibility checks: no SDK loading, queries, filesystem, or network.
import type { SdkInitializeResponse } from "./sdk-types.ts";

export const NATIVE_AUTO_SDK_RANGE = ">=0.3.326 <0.4.0";
export const NATIVE_AUTO_CLI_RANGE = ">=2.1.326 <3.0.0";

type Version = readonly [number, number, number];

/** Stable semver only; build identifiers do not change version precedence. */
function stableVersion(raw: unknown): Version | null {
  if (typeof raw !== "string") return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(raw);
  // JS `$` can match before a final newline: require the entire input as well.
  if (!match || match[0] !== raw) return null;
  const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return [major, minor, patch];
}

function compare(a: Version, b: Version): number {
  for (const i of [0, 1, 2] as const) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

function versionProblem(name: string, raw: unknown, lower: Version, upper: Version, range: string): string | null {
  const version = stableVersion(raw);
  if (version && compare(version, lower) >= 0 && compare(version, upper) < 0) return null;
  const actual = typeof raw === "string" ? JSON.stringify(raw) : raw === null ? "未知（null）" : `未知（${typeof raw}）`;
  return `${name} 实际版本 ${actual} 不兼容原生 auto；兼容范围 ${range}，仅接受稳定、完整的 semver 版本（可带 +build）`;
}

export function nativeAutoVersionProblem(versions: { sdkVersion: string | null; cliVersion: string | null }): string | null {
  return versionProblem("Claude SDK", versions.sdkVersion, [0, 3, 326], [0, 4, 0], NATIVE_AUTO_SDK_RANGE)
    ?? versionProblem("Claude CLI", versions.cliVersion, [2, 1, 326], [3, 0, 0], NATIVE_AUTO_CLI_RANGE);
}

export function nativeAutoInitializationProblem(init: SdkInitializeResponse, externalMcpRequired: boolean): string | null {
  if (init === null || typeof init !== "object" || Array.isArray(init)) {
    return `初始化能力回执无效，拒绝启用原生 auto；兼容范围 ${NATIVE_AUTO_CLI_RANGE} 要求提供有效的对象回执`;
  }
  const cliProblem = versionProblem("Claude CLI 初始化回执", init.claude_code_version, [2, 1, 326], [3, 0, 0], NATIVE_AUTO_CLI_RANGE);
  if (cliProblem) return cliProblem;
  const capabilityPrefix = `Claude CLI 初始化不满足原生 auto 兼容范围 ${NATIVE_AUTO_CLI_RANGE} 的能力要求：`;
  if (init.hook_on_failure_supported !== true) return `${capabilityPrefix}缺少 hook_on_failure_supported===true，无法确认权限 hook 失败即阻止执行，拒绝启用`;
  if (init.hooks_applied !== true) return `${capabilityPrefix}缺少 hooks_applied===true，无法确认平台权限 hook 已应用，拒绝启用`;
  if (externalMcpRequired && init.mcp_servers_applied !== true) return `${capabilityPrefix}缺少 mcp_servers_applied===true，无法确认平台外部 MCP 服务已应用，拒绝启用`;
  return null;
}
