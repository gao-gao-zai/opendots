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
  denyReadConflictProblem,
  denyReadConflicts,
  newPermissionProfileName,
  CODEX_DEFAULT_EXCLUDES,
  envPatternMatches,
  expectedSandbox,
  hostConfigProblem,
  isOfflineHost,
  isOfflineToolSession,
  offlineToolConfigProblem,
} from "./config.ts";
import type { ThreadOpenResponse } from "./protocol.ts";

const INPUT: OpenSessionInput & { permissionProfile: string } = {
  permissionProfile: "opendots",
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
    (p.config!.shell_environment_policy as { set: Record<string, string> }).set.B = "2";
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
  const ws = expectedSandbox({ permissionProfile: "opendots", preset: "workspace_write", network: false });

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
    const wt = expectedSandbox({ permissionProfile: "opendots", preset: "workspace_write", network: false, tmpDir: "/d/tmp/agents/ag_1" });
    expect(wt.excludeSlashTmp).toBe(true);
    const sb = (excludeSlashTmp: boolean) => resp({ sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp } });
    expect(checkSandbox(sb(true), wt).matches).toBe(true);
    const bad = checkSandbox(sb(false), wt);
    expect(bad.matches).toBe(false);
    expect(bad.message).toContain("/tmp 仍然可写");
    // 没给临时目录时不核对这一项。
    expect(checkSandbox(sb(false), ws).matches).toBe(true);
    expect(expectedSandbox({ permissionProfile: "opendots", preset: "read_only", network: false, tmpDir: "/x" }).excludeSlashTmp).toBeNull();
  });

  it("完全访问：dangerFullAccess，没有权限配置，不核对联网", () => {
    const fa = expectedSandbox({ permissionProfile: "opendots", preset: "full_access", network: false });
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

describe("S2 只读计划的断网工具配置", () => {
  const report = { name: "opendots_agent", url: "http://127.0.0.1:4777/mcp", bearerToken: "fixture" };
  const plan = { ...INPUT, executionKind: "workspace" as const, preset: "read_only" as const, network: false,
    offlinePlan: true, mcpServers: [report], disabledMcpServers: ["external", "opendots_agent"] };

  it("项目计划复用断网工具策略，恢复时完整下发，平台汇报 MCP 保持可用", () => {
    expect(isOfflineHost(plan)).toBe(false);
    expect(isOfflineToolSession(plan)).toBe(true);
    const params = buildThreadStartParams(plan);
    expect(params.approvalPolicy).toBe("never");
    expect(params.config).toMatchObject({
      web_search: "disabled", features: { apps: false, plugins: false },
      mcp_servers: { external: { enabled: false }, opendots_agent: {
        enabled: true, url: report.url, http_headers: { Authorization: "Bearer fixture" },
      } },
      permissions: { opendots: { extends: ":read-only", filesystem: { "/data": "deny", "/home/u/.ssh": "deny" }, network: { enabled: false } } },
    });
    expect(buildThreadResumeParams(plan, "existing")).toEqual({ threadId: "existing", ...params, excludeTurns: true });
    expect(appServerArgs("linux", null, isOfflineToolSession(plan))).toEqual(["app-server", "--disable", "apps", "--disable", "plugins"]);
    expect(appServerArgs("win32", "mxc", isOfflineToolSession(plan))).toEqual(["app-server", "-c", 'windows.sandbox="mxc"', "--disable", "apps", "--disable", "plugins"]);
  });

  it("标记不能覆盖写入/联网请求，外部或冒名的注入 MCP 在配置生成前拒绝", () => {
    for (const over of [{ preset: "workspace_write" as const }, { preset: "full_access" as const },
      { network: true }, { executionKind: "host" as const }]) {
      expect(offlineToolConfigProblem({ ...plan, ...over })).toContain("只读");
      expect(() => buildThreadStartParams({ ...plan, ...over })).toThrow("只读");
    }
    for (const server of [{ ...report, name: "external" }, { ...report, url: "https://outside.invalid/mcp" },
      { ...report, url: "file:///tmp/report" }, { ...report, url: "invalid" }]) {
      expect(offlineToolConfigProblem({ ...plan, mcpServers: [server] })).not.toBeNull();
      expect(() => buildThreadStartParams({ ...plan, mcpServers: [server] })).toThrow("MCP");
    }
    expect(offlineToolConfigProblem({ ...plan, mcpServers: [{ ...report, url: "http://[::1]:4777/mcp" }] })).toBeNull();
  });

  it("普通工作区保留原工具配置，S2 项目不套用电脑任务写入根", () => {
    const ordinary = { ...plan, offlinePlan: false };
    const params = buildThreadStartParams(ordinary);
    expect(isOfflineToolSession(ordinary)).toBe(false);
    expect(params.config).not.toHaveProperty("web_search");
    expect(params.config).not.toHaveProperty("features");
    expect(params.config?.mcp_servers).toEqual({ opendots_agent: {
      url: report.url, http_headers: { Authorization: "Bearer fixture" }, default_tools_approval_mode: "approve",
    } });
    expect(hostConfigProblem(plan)).toBeNull();
    expect(() => buildThreadStartParams({ ...plan, writeRoots: undefined, tmpDir: undefined })).not.toThrow();
    const host = { ...ordinary, executionKind: "host" as const, preset: "workspace_write" as const,
      cwd: "/host/work", tmpDir: "/host/tmp", writeRoots: undefined };
    expect(isOfflineHost(host)).toBe(true);
    expect(hostConfigProblem(host)).toContain("写入根");
    expect(() => buildThreadStartParams(host)).toThrow("写入根");
  });
});

describe("权限配置名（m7-spec 8.4：项目层的 .codex/config.toml 不能往我们的权限配置里加可写目录）", () => {
  const { permissionProfile: _ignored, ...noName } = INPUT;
  it("不给名字时每次现生成一个猜不到的：opendots_ 加 32 位十六进制，config 里的键和 default_permissions 一致", () => {
    const a = buildThreadStartParams(noName).config as Record<string, any>;
    const b = buildThreadStartParams(noName).config as Record<string, any>;
    expect(a.default_permissions).toMatch(/^opendots_[0-9a-f]{32}$/);
    expect(Object.keys(a.permissions)).toEqual([a.default_permissions]);
    expect(b.default_permissions).not.toBe(a.default_permissions);
    // 以前的固定名字不再出现：项目里写 [permissions.opendots] 合并不到我们用的那份上
    expect(a.permissions.opendots).toBeUndefined();
    expect(newPermissionProfileName()).not.toBe(newPermissionProfileName());
    expect(newPermissionProfileName("opendots_check_")).toMatch(/^opendots_check_[0-9a-f]{32}$/);
  });

  it("给了名字（驱动每个会话生成一次）：开线程和恢复都用它，核对也按它", () => {
    const start = buildThreadStartParams({ ...INPUT, permissionProfile: "opendots_abc" }).config as Record<string, any>;
    const resume = buildThreadResumeParams({ ...INPUT, permissionProfile: "opendots_abc" }, "th").config as Record<string, any>;
    expect(start.default_permissions).toBe("opendots_abc");
    expect(resume.default_permissions).toBe("opendots_abc");
    const ex = expectedSandbox({ permissionProfile: "opendots_abc", preset: "workspace_write", network: true });
    const r = resp({ sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: true, excludeSlashTmp: false, excludeTmpdirEnvVar: false }, activePermissionProfile: { id: "opendots_abc", extends: ":workspace" } });
    expect(checkSandbox(r, ex).matches).toBe(true);
    // Codex 用的是项目里那份同名但不是我们的配置（名字对不上）：核对不过
    expect(checkSandbox({ ...r, activePermissionProfile: { id: "opendots", extends: ":workspace" } }, ex).matches).toBe(false);
  });

  it("核对要用的预期没有名字时直接报错，完全访问不用名字", () => {
    expect(() => expectedSandbox({ preset: "workspace_write", network: false })).toThrow(/权限配置名/);
    expect(() => expectedSandbox({ preset: "read_only", network: false })).toThrow(/权限配置名/);
    expect(expectedSandbox({ preset: "full_access", network: false }).permissionProfile).toBeNull();
  });
});

describe("拒绝读取和工作目录、可写目录冲突（m7-spec 8.4，不悄悄去掉）", () => {
  it("只读：等于或者包含工作目录的报错，点名条目，不下发权限配置；在里面的、兄弟目录不算", () => {
    const input = { ...INPUT, preset: "read_only" as const, cwd: "/w", denyRead: ["/home/u/.ssh", "/w/secret", "/wx"] };
    expect(denyReadConflicts(input)).toEqual([]);
    expect(Object.keys((buildThreadStartParams(input).config as Record<string, any>).permissions.opendots.filesystem)).toEqual(["/home/u/.ssh", "/w/secret", "/wx"]);
    const bad = { ...input, denyRead: [...input.denyRead, "/w", "/"] };
    expect(denyReadConflicts(bad).map((c) => c.entry)).toEqual(["/w", "/"]);
    expect(denyReadConflictProblem(bad)).toMatch(/拒绝读取的 \/w 就是只读的工作目录 \/w.*拒绝读取的 \/ 包含了只读的工作目录 \/w/);
    expect(() => buildThreadStartParams(bad)).toThrow(/拒绝读取的清单和工作目录冲突/);
  });

  it("工作目录在整个拒绝的凭据目录里面（比如 ~/.claude 用 git 管、开成项目），只读：报错，不是把凭据目录放开", () => {
    const input = { ...INPUT, preset: "read_only" as const, cwd: "/home/u/.claude/proj", denyRead: ["/home/u/.claude", "/home/u/.ssh"] };
    expect(denyReadConflicts(input)).toEqual([{ entry: "/home/u/.claude", root: "/home/u/.claude/proj", what: "工作目录", writable: false }]);
    expect(() => buildThreadStartParams(input)).toThrow(/拒绝读取的 \/home\/u\/\.claude 包含了只读的工作目录/);
    // 电脑任务的只读、ask 也一样
    expect(denyReadConflicts({ ...input, preset: "ask" })).toHaveLength(1);
    expect(denyReadConflicts({ ...input, executionKind: "host" })).toHaveLength(1);
  });

  it("工作区可写：可写目录严格在拒绝读取的目录里面照旧（X13 实测可写目录赢）；正好等于工作目录、临时目录的报错", () => {
    const input = { ...INPUT, cwd: "/data/w", tmpDir: "/data/tmp/agents/ag_1", denyRead: ["/data", "/data/w/secret"] };
    expect(denyReadConflicts(input)).toEqual([]);
    expect(Object.keys((buildThreadStartParams(input).config as Record<string, any>).permissions.opendots.filesystem)).toEqual(["/data", "/data/w/secret", ":slash_tmp"]);
    expect(denyReadConflicts({ ...input, denyRead: ["/data/w/"] })).toEqual([{ entry: "/data/w/", root: "/data/w", what: "工作目录", writable: true }]);
    expect(() => buildThreadStartParams({ ...input, denyRead: ["/data/w"] })).toThrow(/拒绝读取的 \/data\/w 正好是可写的工作目录/);
    expect(denyReadConflicts({ ...input, denyRead: ["/data/tmp/agents/ag_1"] })[0]!.what).toBe("临时目录");
    // 没给临时目录时它不是可写目录
    expect(denyReadConflicts({ ...input, tmpDir: null, denyRead: ["/data/tmp/agents/ag_1"] })).toEqual([]);
    // 完全访问不下发权限配置，不算
    expect(denyReadConflicts({ ...input, preset: "full_access", denyRead: ["/data/w"] })).toEqual([]);
  });

  it("电脑任务的可写：写入根（含输出目录）正好等于条目的报错，严格在里面的照旧", () => {
    const host = { ...INPUT, executionKind: "host" as const, cwd: "/h/work", tmpDir: "/h/tmp", writeRoots: ["/h/work", "/h/out", "/h/tmp"], denyRead: ["/h"] };
    expect(denyReadConflicts(host)).toEqual([]);
    expect(denyReadConflicts({ ...host, denyRead: ["/h/out"] })).toEqual([{ entry: "/h/out", root: "/h/out", what: "写入根", writable: true }]);
  });

  it("名字以 .. 开头的子目录也算在里面；Windows 路径不分大小写", () => {
    expect(denyReadConflicts({ preset: "read_only", cwd: "/a/..c/w", denyRead: ["/a", "/a/..c/w/x", "/b"] }).map((c) => c.entry)).toEqual(["/a"]);
    expect(denyReadConflicts({ preset: "ask", cwd: "C:\\Users\\U\\w", denyRead: ["c:\\users\\u", "C:\\Users\\U\\.ssh"] }).map((c) => c.entry)).toEqual(["c:\\users\\u"]);
  });
});
