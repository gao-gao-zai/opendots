// SPDX-License-Identifier: MIT
// Pure compatibility cases: never import a real SDK or create a query.
import { describe, expect, it } from "vitest";
import { NATIVE_AUTO_CLI_RANGE, NATIVE_AUTO_SDK_RANGE, nativeAutoInitializationProblem, nativeAutoVersionProblem } from "../src/native-auto-compat.ts";
import type { SdkInitializeResponse } from "../src/sdk-types.ts";

const supported = { sdkVersion: "0.3.326", cliVersion: "2.1.326" };
const ready = { claude_code_version: "2.1.326", hook_on_failure_supported: true, hooks_applied: true, mcp_servers_applied: true };
const init = (over: Record<string, unknown> = {}): SdkInitializeResponse => ({ ...ready, ...over }) as SdkInitializeResponse;

describe("native auto stable version compatibility", () => {
  it("publishes the supported ranges", () => {
    expect(NATIVE_AUTO_SDK_RANGE).toBe(">=0.3.326 <0.4.0");
    expect(NATIVE_AUTO_CLI_RANGE).toBe(">=2.1.326 <3.0.0");
  });

  it.each(["0.3.326", "0.3.327", "0.3.1000", "0.3.9007199254740991", "0.3.326+build.01-x", "0.3.327+0"])("accepts SDK %s", (sdkVersion) => {
    expect(nativeAutoVersionProblem({ ...supported, sdkVersion })).toBeNull();
  });
  it.each(["2.1.326", "2.1.327", "2.1.1000", "2.2.0", "2.10.0", "2.999.999", "2.1.326+build.01-x", "2.2.0+0"])("accepts CLI %s", (cliVersion) => {
    expect(nativeAutoVersionProblem({ ...supported, cliVersion })).toBeNull();
  });
  it.each(["0.0.326", "0.2.999", "0.3.325", "0.3.325+build", "0.4.0", "0.4.0+build", "0.4.1", "1.0.0"])("rejects SDK range boundary %s", (sdkVersion) => {
    const problem = nativeAutoVersionProblem({ ...supported, sdkVersion });
    expect(problem).toContain(JSON.stringify(sdkVersion));
    expect(problem).toContain(NATIVE_AUTO_SDK_RANGE);
    expect(problem).toContain("兼容范围");
    expect(problem).toContain("SDK");
  });
  it.each(["0.1.326", "1.99.999", "2.0.999", "2.1.325", "2.1.325+build", "3.0.0", "3.0.0+build", "3.1.0"])("rejects CLI range boundary %s", (cliVersion) => {
    const problem = nativeAutoVersionProblem({ ...supported, cliVersion });
    expect(problem).toContain(JSON.stringify(cliVersion));
    expect(problem).toContain(NATIVE_AUTO_CLI_RANGE);
    expect(problem).toContain("兼容范围");
    expect(problem).toContain("CLI");
  });
  it.each([
    "", "unknown", "v2.1.326", "2.1", "2.1.326.0", " 2.1.326", "2.1.326 ", "2.1.326\n", "2.1.326\r\n",
    "02.1.326", "2.01.326", "2.1.0326", "+2.1.326", "-2.1.326", "2.1.-326", "2.1.3e2", "2.1.0x146",
    "2.1.326-beta", "2.1.326-rc.1+build", "2.1.326+", "2.1.326+bad..build", "2.1.326+build_1",
    "2.1.326+build+again", "2.1.326+build\n", "9007199254740992.1.326", "2.9007199254740992.326", "2.1.9007199254740992",
    "0.3.326-beta", "0.3.326-rc.1+build", "0.03.326", "0.3.0326", "0.3.326+bad..build", "0.3.9007199254740992",
  ])("rejects malformed or unstable semver %j", (version) => {
    expect(nativeAutoVersionProblem({ ...supported, sdkVersion: version })).not.toBeNull();
    expect(nativeAutoVersionProblem({ ...supported, cliVersion: version })).not.toBeNull();
  });
  it.each(["sdkVersion", "cliVersion"] as const)("rejects unknown %s", (key) => {
    const problem = nativeAutoVersionProblem({ ...supported, [key]: null });
    expect(problem).toContain("null");
    expect(problem).toContain(key === "sdkVersion" ? NATIVE_AUTO_SDK_RANGE : NATIVE_AUTO_CLI_RANGE);
  });
});

describe("native auto initialization capabilities", () => {
  it("rejects null and undefined receipts without throwing", () => {
    for (const receipt of [null, undefined]) {
      const problem = nativeAutoInitializationProblem(receipt as unknown as SdkInitializeResponse, true);
      expect(problem).toContain("初始化能力回执无效，拒绝启用");
      expect(problem).toContain("兼容范围");
    }
  });
  it("rejects primitive receipts without throwing", () => {
    for (const receipt of [true, 1, "2.1.326"]) {
      expect(nativeAutoInitializationProblem(receipt as unknown as SdkInitializeResponse, true)).toContain("初始化能力回执无效，拒绝启用");
    }
  });
  it("rejects array receipts even when capability properties are present", () => {
    const receipt = Object.assign([], ready);
    expect(nativeAutoInitializationProblem(receipt as unknown as SdkInitializeResponse, true)).toContain("初始化能力回执无效，拒绝启用");
  });
  it("requires affirmative capabilities on every initialization, including a later receipt", () => {
    expect(nativeAutoInitializationProblem(init(), true)).toBeNull();
    expect(nativeAutoInitializationProblem(init({ hooks_applied: false }), true)).toContain("hooks_applied===true");
    expect(nativeAutoInitializationProblem(init(), true)).toBeNull();
  });
  it("does not require an MCP receipt when no MCP configuration is needed", () => {
    expect(nativeAutoInitializationProblem(init({ mcp_servers_applied: undefined }), false)).toBeNull();
    expect(nativeAutoInitializationProblem(init({ mcp_servers_applied: false }), false)).toBeNull();
  });
  for (const flag of ["hook_on_failure_supported", "hooks_applied", "mcp_servers_applied"] as const) {
    it(`rejects missing ${flag}`, () => {
      const receipt: Record<string, unknown> = { ...ready };
      delete receipt[flag];
      expect(nativeAutoInitializationProblem(receipt as SdkInitializeResponse, true)).toContain(`${flag}===true`);
    });
    it.each([undefined, false, "true", 1, null])(`requires literal true for ${flag}, rejecting %j`, (value) => {
      const problem = nativeAutoInitializationProblem(init({ [flag]: value }), true);
      expect(problem).toContain(`${flag}===true`);
      expect(problem).toContain("兼容范围");
    });
  }
  it.each(["2.1.327", "2.2.0", "2.10.0+build.01"])("accepts compatible actual CLI %s", (claude_code_version) => {
    expect(nativeAutoInitializationProblem(init({ claude_code_version }), true)).toBeNull();
  });
  it.each([undefined, null, 2.1326, true, "unknown", "2.1.325", "2.1.326-rc.1", "3.0.0", "2.1.326\n"])("rejects incompatible actual CLI %j even with affirmative flags", (claude_code_version) => {
    const problem = nativeAutoInitializationProblem(init({ claude_code_version }), true);
    expect(problem).toContain("初始化回执");
    expect(problem).toContain(NATIVE_AUTO_CLI_RANGE);
  });
});
