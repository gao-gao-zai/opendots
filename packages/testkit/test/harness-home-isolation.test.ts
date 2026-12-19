// SPDX-License-Identifier: GPL-3.0-or-later
// 守卫：测试不碰开发机真的主目录（~/.codex、~/.claude、~/.config、~/.gitconfig）。
// - 测试进程：vitest 的 setupFiles 把 HOME 换成临时目录，去掉指到真主目录的 CODEX_HOME、XDG_*、git 全局配置（test-home.ts）；
// - 场景：平台的 hostEnv 是 <临时根目录>/home，Scenario.create 遇到指到真主目录的 HOME、CODEX_HOME、git 配置直接报错；
// - Codex 大脑找 CODEX_HOME（dotToolCheck 从那里复制 config.toml）、检查用的真 codex sandbox、平台的 git、拒绝读取清单都按场景的主目录算。
// 以前场景的 HOME 是真的（/root）：后台的 dotToolCheck 复制过真的 ~/.codex/config.toml，codex sandbox 读真的 config.toml、
// 往 ~/.codex/tmp 写辅助程序，平台的 git 读真的 ~/.gitconfig。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  Scenario,
  ScenarioError,
  fauxAssistantMessage,
  fauxToolCall,
  git,
  homeIsolationProblems,
  isInRealHome,
  lastToolResult,
  realHomes,
  testGitEnv,
} from "../src/index.ts";
import { sandboxTestTimeout } from "./helpers/sandbox-timeout.ts";
import { mockSandboxOptions } from "./helpers/mock-sandbox.ts";

let s: Scenario | null = null;
const scratch: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("测试进程", () => {
  test("认得出真的主目录（不然守卫什么也挡不住）", () => {
    expect(realHomes().length).toBeGreaterThan(0);
  });

  test("HOME 和 os.homedir() 是临时目录，CODEX_HOME、XDG_CONFIG_HOME、git 全局配置都不指到真的主目录，git 不读系统配置", () => {
    expect(isInRealHome(process.env.HOME ?? "")).toBe(false);
    expect(isInRealHome(homedir())).toBe(false);
    expect(homeIsolationProblems(process.env)).toEqual([]);
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe("1");
  });

  test("testkit 自己跑的 git：临时主目录，不读全局、系统配置", () => {
    const env = testGitEnv();
    expect(homeIsolationProblems(env)).toEqual([]);
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe(process.platform === "win32" ? "NUL" : "/dev/null");
  });

  test("守卫认得出指到真主目录的变量：主目录本身、里面的 .codex、.config、.gitconfig；临时目录不算", () => {
    const real = realHomes()[0]!;
    const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
    expect(homeIsolationProblems({ [homeKey]: real })).toHaveLength(1);
    const safeHome = { [homeKey]: join(process.env.TEMP ?? "/tmp", "opendots-guard") };
    expect(homeIsolationProblems({ ...safeHome, CODEX_HOME: join(real, ".codex") })[0]).toMatch(/^CODEX_HOME=/);
    expect(homeIsolationProblems({ ...safeHome, XDG_CONFIG_HOME: join(real, ".config") })[0]).toMatch(/^XDG_CONFIG_HOME=/);
    expect(homeIsolationProblems({ ...safeHome, GIT_CONFIG_GLOBAL: join(real, ".gitconfig") })[0]).toMatch(/^GIT_CONFIG_GLOBAL=/);
    expect(homeIsolationProblems({ ...safeHome, CLAUDE_CONFIG_DIR: join(real, ".claude") })[0]).toMatch(/^CLAUDE_CONFIG_DIR=/);
    // 没给 HOME：平台会退回 os.homedir()，也算
    expect(homeIsolationProblems({ PATH: "/bin" })[0]).toMatch(/没有给/);
    expect(homeIsolationProblems({ ...safeHome, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" })).toEqual([]);
  });
});

describe("场景", () => {
  test("平台的环境是 <临时根目录>/home：HOME 不指到真的主目录，重启后不变", async () => {
    s = await Scenario.create();
    const home = join(s.root, "home");
    expect(s.hostEnv.HOME).toBe(home);
    expect(homeIsolationProblems(s.hostEnv)).toEqual([]);
    s = await s.restart();
    expect(s.hostEnv.HOME).toBe(home);
  });

  test("Codex 大脑找 CODEX_HOME 按场景的主目录算（dotToolCheck 从这里复制 config.toml），不是 os.homedir()", async () => {
    s = await Scenario.create();
    const codexHome = join(s.root, "home", ".codex");
    expect(await s.app.externalDots.brainUserInstructions("codex")).toBeNull();
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "AGENTS.md"), "场景主目录里的说明\n");
    expect(await s.app.externalDots.brainUserInstructions("codex")).toEqual({ path: join(codexHome, "AGENTS.md"), file: "AGENTS.md" });
  });

  test.each([
    ["HOME", (real: string) => ({ HOME: real })],
    ["CODEX_HOME", (real: string) => ({ HOME: "/tmp/opendots-guard", CODEX_HOME: join(real, ".codex") })],
    ["XDG_CONFIG_HOME", (real: string) => ({ HOME: "/tmp/opendots-guard", XDG_CONFIG_HOME: join(real, ".config") })],
    ["GIT_CONFIG_GLOBAL", (real: string) => ({ HOME: "/tmp/opendots-guard", GIT_CONFIG_GLOBAL: join(real, ".gitconfig") })],
  ])("测试给的 hostEnv 里 %s 指到真的主目录：Scenario.create 直接报错，不起服务", async (_k, env) => {
    const hostEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", ...env(realHomes()[0]!) };
    await expect(Scenario.create({ app: { hostEnv } })).rejects.toThrow(ScenarioError);
    await expect(Scenario.create({ app: { hostEnv } })).rejects.toThrow(/真的主目录/);
  });

  test("检查进程看到的主目录、平台 git 读的全局配置都是场景的主目录（Windows 使用无隔离假 runner）", async () => {
    const bin = mkdtempSync(join(tmpdir(), "opendots-home-runner-"));
    scratch.push(bin);
    s = await Scenario.create({
      ...(process.platform === "win32" ? { app: mockSandboxOptions(bin) } : {}),
      files: { "README.md": "# demo\n", ".gitignore": "home.txt\n" },
      script: async (sess) => {
        writeFileSync(join(sess.input.cwd, "NOTES.md"), "改了\n");
        await sess.submitReport({ status: "done", summary: "改好了" });
        sess.endTurn("completed");
      },
    });
    const sc = s;
    const home = join(sc.root, "home");
    // 场景主目录里的 git 全局配置：平台的检查点提交按它补提交身份（真的 ~/.gitconfig 里有什么都不该用上）
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = 场景主目录\n\temail = scenario-home@example.test\n");
    // Windows 假 runner 只验证环境传递；Linux 仍运行真的 codex sandbox，不调模型。
    await sc.approveCommand("init", "home", process.platform === "win32" ? 'echo "home=$env:USERPROFILE"' : 'echo "home=$HOME"');
    sc.model.script(
      fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "home" })),
      (ctx) =>
        fauxAssistantMessage(
          fauxToolCall("agent_spawn", {
            title: "改说明",
            brief: "改 NOTES.md。完成后用 submit_report 汇报。",
            workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
            preset: "workspace_write",
            changeScope: ["NOTES.md"],
          }),
        ),
      fauxAssistantMessage("已经派出去了。"),
    );
    await sc.tell("开个工作区派个 Agent");
    await sc.until("Agent 这一轮收尾完", () => sc.find("agents")[0]?.status === "completed");

    const init = sc.one("checkRuns", { kind: "init" });
    expect(init.status).toBe("passed");
    // 只有这一行：codex 的临时目录（场景的 <临时根目录>/tmp）不包住主目录，它像真用时一样在 CODEX_HOME 下建辅助程序，不多打 WARNING
    expect(init.results[0]!.outputTail).toBe(`home=${home}`);
    // Agent 的拒绝读取清单（D-134）也按场景的主目录算：~/.ssh、Codex 的登录凭据
    expect(sc.codex.sessions[0]!.input.denyRead).toEqual(expect.arrayContaining([join(home, ".ssh"), join(home, ".codex", "auth.json")]));
    expect(sc.codex.sessions[0]!.input.denyRead.filter((p) => isInRealHome(p))).toEqual([]);
    const ws = sc.get("workspaces", sc.one("agents").workspaceId!);
    expect(git(sc.repo, "log", "-1", "--format=%s", ws.branch!)).toContain("opendots checkpoint");
    expect(git(sc.repo, "log", "-1", "--format=%an <%ae>", ws.branch!)).toBe("场景主目录 <scenario-home@example.test>");
  }, sandboxTestTimeout);
});
