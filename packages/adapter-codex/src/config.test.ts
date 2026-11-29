// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { OpenSessionInput } from "@opendots/contracts";
import {
  appServerArgs,
  approvalPolicyFor,
  buildThreadResumeParams,
  buildThreadStartParams,
  checkSandbox,
  CODEX_CORE_ENV,
  CODEX_DEFAULT_EXCLUDES,
  envPatternMatches,
  expectedSandbox,
} from "./config.ts";
import type { ThreadOpenResponse } from "./protocol.ts";

const INPUT: OpenSessionInput = {
  agentId: "ag_1",
  generation: 1,
  cwd: "/w",
  model: "gpt-6-luna",
  reasoningEffort: "medium",
  preset: "workspace_write",
  network: true,
  env: { HTTP_PROXY: "http://127.0.0.1:10808", LANG: "C.UTF-8" },
  denyRead: ["/data", "/home/u/.ssh"],
  developerInstructions: "做完调用 submit_report。",
  mcpServers: [{ name: "opendots", url: "http://127.0.0.1:4777/mcp", bearerToken: "tok" }],
  resume: null,
};

function resp(over: Partial<ThreadOpenResponse> & Pick<ThreadOpenResponse, "sandbox">): ThreadOpenResponse {
  return {
    thread: { id: "th" },
    model: "gpt-6-luna",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    activePermissionProfile: { id: "opendots", extends: ":workspace" },
    ...over,
  } as ThreadOpenResponse;
}

describe("线程配置", () => {
  it("workspace_write：权限配置、联网、拒绝读取、MCP、环境变量策略", () => {
    expect(buildThreadStartParams(INPUT)).toEqual({
      cwd: "/w",
      model: "gpt-6-luna",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      developerInstructions: "做完调用 submit_report。",
      config: {
        model_reasoning_effort: "medium",
        shell_environment_policy: {
          inherit: "core",
          ignore_default_excludes: false,
          exclude: ["*_PROXY", "CODEX_*", "OPENDOTS_*"],
          set: { HTTP_PROXY: "http://127.0.0.1:10808", LANG: "C.UTF-8" },
        },
        mcp_servers: {
          opendots: { url: "http://127.0.0.1:4777/mcp", http_headers: { Authorization: "Bearer tok" }, default_tools_approval_mode: "approve" },
        },
        permissions: { opendots: { extends: ":workspace", filesystem: { "/data": "deny", "/home/u/.ssh": "deny" }, network: { enabled: true } } },
        default_permissions: "opendots",
      },
    });
  });

  it("workspace_write 带私有临时目录（D-170）：/tmp 只读，TMPDIR 指向私有目录；其他预设不受影响", () => {
    const p = buildThreadStartParams({ ...INPUT, tmpDir: "/data/tmp/agents/ag_1" });
    const cfg = p.config as Record<string, any>;
    expect(cfg.permissions.opendots.filesystem).toEqual({ "/data": "deny", "/home/u/.ssh": "deny", ":slash_tmp": "read" });
    expect(cfg.shell_environment_policy.set).toEqual({ HTTP_PROXY: "http://127.0.0.1:10808", LANG: "C.UTF-8", TMPDIR: "/data/tmp/agents/ag_1" });
    // 恢复时同样的配置。
    expect((buildThreadResumeParams({ ...INPUT, tmpDir: "/data/tmp/agents/ag_1" }, "th").config as Record<string, any>).permissions).toEqual(cfg.permissions);
    for (const preset of ["read_only", "full_access"] as const) {
      const o = buildThreadStartParams({ ...INPUT, preset, tmpDir: "/data/tmp/agents/ag_1" }).config as Record<string, any>;
      expect(o.permissions?.opendots?.filesystem?.[":slash_tmp"]).toBeUndefined();
      expect(o.shell_environment_policy.set.TMPDIR).toBeUndefined();
    }
    // 没给（比如 Windows）：照旧。
    const plain = buildThreadStartParams({ ...INPUT, tmpDir: null }).config as Record<string, any>;
    expect(plain.permissions.opendots.filesystem[":slash_tmp"]).toBeUndefined();
  });

  it("read_only 继承 :read-only，从不审批", () => {
    const p = buildThreadStartParams({ ...INPUT, preset: "read_only", network: false });
    expect(p.approvalPolicy).toBe("never");
    expect(p.sandbox).toBeUndefined();
    expect(p.config?.permissions).toEqual({ opendots: { extends: ":read-only", filesystem: { "/data": "deny", "/home/u/.ssh": "deny" }, network: { enabled: false } } });
  });

  it("full_access 用 sandbox 参数，不下发权限配置", () => {
    const p = buildThreadStartParams({ ...INPUT, preset: "full_access" });
    expect(p.sandbox).toBe("danger-full-access");
    expect(p.approvalPolicy).toBe("never");
    expect(p.config).not.toHaveProperty("permissions");
    expect(p.config).not.toHaveProperty("default_permissions");
  });

  it("没有模型、思考强度、说明时省掉对应字段", () => {
    const p = buildThreadStartParams({ ...INPUT, model: null, reasoningEffort: null, developerInstructions: "", mcpServers: [] });
    expect(p).not.toHaveProperty("model");
    expect(p.developerInstructions).toBeNull();
    expect(p.config).not.toHaveProperty("model_reasoning_effort");
    expect(p.config?.mcp_servers).toEqual({});
  });

  it("inheritEnv（m7-spec 9.1）：inherit=all，include_only 只留 core、要带的名字和 set 的名字，exclude 去掉挡住它们的 *_PROXY", () => {
    const names = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"];
    const p = buildThreadStartParams({ ...INPUT, env: { LANG: "C.UTF-8" }, inheritEnv: [...names, "HTTPS_PROXY"], tmpDir: "/t/ag" });
    const policy = (p.config as Record<string, any>).shell_environment_policy;
    expect(policy).toEqual({
      inherit: "all",
      ignore_default_excludes: false,
      exclude: ["CODEX_*", "OPENDOTS_*"],
      set: { LANG: "C.UTF-8", TMPDIR: "/t/ag" },
      include_only: [...CODEX_CORE_ENV, ...names, "LANG"],
    });
    // 代理变量名不会被 Codex 默认的 KEY、SECRET、TOKEN 过滤挡掉；core 和 set 的名字过得了 include_only
    for (const n of names) expect(CODEX_DEFAULT_EXCLUDES.some((x) => envPatternMatches(x, n))).toBe(false);
    for (const n of names) expect(envPatternMatches("*_PROXY", n)).toBe(true);
    expect(envPatternMatches("*KEY*", "openai_api_key")).toBe(true);
    expect(envPatternMatches("CODEX_*", "CODEXHOME")).toBe(false);
    // 空的、不给的：照原来的 core
    expect((buildThreadStartParams({ ...INPUT, inheritEnv: [] }).config as Record<string, any>).shell_environment_policy.inherit).toBe("core");
    // 会被默认过滤挡掉的、不是变量名的：报错，不悄悄带不过去
    expect(() => buildThreadStartParams({ ...INPUT, inheritEnv: ["MY_TOKEN"] })).toThrow(/默认过滤/);
    expect(() => buildThreadStartParams({ ...INPUT, inheritEnv: ["*"] })).toThrow(/变量名不对/);
  });

  it("不改动输入", () => {
    const env = { A: "1" };
    const p = buildThreadStartParams({ ...INPUT, env });
    (p.config?.shell_environment_policy as { set: Record<string, string> }).set.B = "2";
    expect(env).toEqual({ A: "1" });
  });

  it("恢复：同样的完整配置，加上 threadId 和 excludeTurns", () => {
    const p = buildThreadResumeParams(INPUT, "th_old");
    expect(p).toEqual({ threadId: "th_old", ...buildThreadStartParams(INPUT), excludeTurns: true });
  });

  it("审批策略", () => {
    expect(approvalPolicyFor("workspace_write")).toBe("on-request");
    expect(approvalPolicyFor("read_only")).toBe("never");
    expect(approvalPolicyFor("full_access")).toBe("never");
  });
});

describe("沙箱核对", () => {
  const ws = expectedSandbox({ preset: "workspace_write", network: false });

  it("一致", () => {
    const c = checkSandbox(resp({ sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } }), ws);
    expect(c.matches).toBe(true);
    expect(c.reported).toMatchObject({ permissionProfile: "opendots", approvalPolicy: "on-request", approvalsReviewer: "user" });
  });

  it("联网、审批策略、审批人不一致都报出来", () => {
    const c = checkSandbox(
      resp({
        sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        approvalPolicy: "never",
        approvalsReviewer: "auto_review",
      }),
      ws,
    );
    expect(c.matches).toBe(false);
    expect(c.message).toBe('沙箱核对不一致：联网是 true，预期 false；审批策略是 "never"，预期 "on-request"；审批人是 auto_review，预期 user');
  });

  it("响应里没有 activePermissionProfile 时不核对配置名", () => {
    const r = resp({ sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } });
    delete r.activePermissionProfile;
    expect(checkSandbox(r, ws).matches).toBe(true);
    expect(checkSandbox({ ...r, activePermissionProfile: { id: "other", extends: null } }, ws).message).toContain("权限配置是 other，预期 opendots");
  });

  it("带私有临时目录时核对 /tmp 是否确实只读（D-170）", () => {
    const wt = expectedSandbox({ preset: "workspace_write", network: false, tmpDir: "/d/tmp/agents/ag_1" });
    expect(wt.excludeSlashTmp).toBe(true);
    const sb = (excludeSlashTmp: boolean) => resp({ sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp } });
    expect(checkSandbox(sb(true), wt).matches).toBe(true);
    const bad = checkSandbox(sb(false), wt);
    expect(bad.matches).toBe(false);
    expect(bad.message).toContain("/tmp 仍然可写");
    // 没给临时目录时不核对这一项。
    expect(checkSandbox(sb(false), ws).matches).toBe(true);
    expect(expectedSandbox({ preset: "read_only", network: false, tmpDir: "/x" }).excludeSlashTmp).toBeNull();
  });

  it("完全访问：dangerFullAccess，没有权限配置，不核对联网", () => {
    const fa = expectedSandbox({ preset: "full_access", network: false });
    expect(checkSandbox(resp({ sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never", activePermissionProfile: null }), fa).matches).toBe(true);
    expect(checkSandbox(resp({ sandbox: { type: "readOnly", networkAccess: false }, approvalPolicy: "never", activePermissionProfile: null }), fa).matches).toBe(false);
  });
});

describe("app-server 参数", () => {
  it("只在 Windows 上指定沙箱实现", () => {
    expect(appServerArgs("linux", "mxc")).toEqual(["app-server"]);
    expect(appServerArgs("win32", null)).toEqual(["app-server"]);
    expect(appServerArgs("win32", "elevated")).toEqual(["app-server", "-c", 'windows.sandbox="elevated"']);
  });
});
