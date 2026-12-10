// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 37：单实例保护、启动自检、日志文件。
// - 同一个数据目录已经有实例在跑时，第二个实例（同一进程里再建一个，或者另起一个真的 node main.ts）拒绝启动，
//   而且不会把第一个实例的子进程当残留清掉（5.8 第 1 步之前就拦住）。
// - 启动自检（D-112、6.1）：Node 低于 24.15、git 低于 2.38 时不启动，什么都不动；GET /system 照样报告。
// - 日志：服务交给各模块的日志先脱敏（D-134）再写进 logs/opendots-<日期>.log。
// 不调用任何模型，Codex 用的是假的；另起的 main.ts 的 PATH 里只有 node，找不到 codex。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import {
  InstanceLockedError,
  StartupCheckError,
  createFileLogger,
  createOpenDots,
  createProcessManager,
  type Logger,
  type OpenDots,
  type OpenDotsOptions,
  type PlatformProcessManager,
  type ProcessManagerDeps,
} from "@opendots/server";
import { FakeCodex, Scenario, fauxAssistantMessage, fauxToolCall, lastToolResult, noRealCodexBrain } from "../src/index.ts";
import { testHostEnv } from "../src/scenario.ts";
import { mockWindowsSandboxRuntime } from "../src/mock-windows-sandbox.ts";

let s: Scenario | null = null;
const apps: OpenDots[] = [];
const scratch: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  await s?.close();
  s = null;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MAIN_TS = fileURLToPath(new URL("../../server/src/main.ts", import.meta.url));

function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "opendots-s33-"));
  scratch.push(d);
  return d;
}

/** 进程还活着（僵尸进程算已经结束）。 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

interface Spy {
  cleanupLeftovers: number;
  factory: number;
  logger: ProcessManagerDeps["logger"] | null;
}

/** 包一层进程管理器：记下有没有清理过残留进程；可以让 `git version` 报一个旧版本。 */
function spyingProcessManager(spy: Spy, fakeGitVersion?: string): (deps: ProcessManagerDeps) => PlatformProcessManager {
  return (deps) => {
    spy.factory += 1;
    spy.logger = deps.logger;
    const pm = createProcessManager(deps);
    return new Proxy(pm, {
      get(target, key, receiver) {
        if (key === "cleanupLeftovers")
          return (...args: Parameters<PlatformProcessManager["cleanupLeftovers"]>) => {
            spy.cleanupLeftovers += 1;
            return target.cleanupLeftovers(...args);
          };
        if (key === "runPlatform" && fakeGitVersion)
          return (file: string, args: string[], o: Parameters<PlatformProcessManager["runPlatform"]>[2]) =>
            args[0] === "version" ? Promise.resolve({ code: 0, stdout: `git version ${fakeGitVersion}\n`, stderr: "" }) : target.runPlatform(file, args, o);
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
  };
}

const QUIET: Logger = { info: () => {}, warn: () => {}, error: () => {} };

/** 直接建一个服务（不经过 Scenario，失败时也拿得到它）。 */
function bareApp(dataDir: string, extra: Partial<OpenDotsOptions> = {}): OpenDots {
  const app = createOpenDots({
    dataDir,
    // 主密钥放在数据目录外面（D-78 第 2 点），测试里也不碰真的配置目录。
    masterKeyFile: join(dirname(dataDir), "keys", "master.key"),
    port: null,
    hostEnv: testHostEnv(dirname(dataDir)),
    ...(process.platform === "win32" ? { windowsSandboxRuntime: mockWindowsSandboxRuntime } : {}),
    logger: QUIET,
    createDriver: (pm) => new FakeCodex({ processManager: pm }),
    // 和场景外壳一样：后台的 dotToolCheck 不起真的 codex
    dotBrains: { codex: noRealCodexBrain() },
    watchdog: false,
    ...extra,
  });
  apps.push(app);
  return app;
}

/** 让 Dot 申请一个 worktree，派一个一直在跑的 Agent，等它的进程起来。返回进程号。 */
async function runningAgentPid(sc: Scenario): Promise<number> {
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "long" })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: "一直在做",
          brief: "做一件很久的事。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset: "workspace_write",
        }),
      ),
    fauxAssistantMessage("派出去了。"),
  );
  await sc.tell("派个 Agent 做件很久的事");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running" && sc.find("processes", { status: "running" }).length > 0);
  return sc.find("processes", { status: "running" })[0]!.pid;
}

/** 另起一个真的 node packages/server/src/main.ts，指向同一个数据目录。PATH 默认只有 node 所在的目录。 */
function runMain(dataDir: string, home: string, path = dirname(process.execPath)): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(process.execPath, [MAIN_TS], {
    env: { ...testHostEnv(home), PATH: path, OPENDOTS_DATA_DIR: dataDir, OPENDOTS_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  child.stdout.resume();
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  return new Promise((resolve) =>
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    }),
  );
}

test.runIf(process.platform === "linux")("场景 37：同一个数据目录的第二个实例拒绝启动，不动第一个实例的子进程", async () => {
  s = await Scenario.create({ script: async (sess) => sess.message("开始做了") });
  const sc = s;
  const pid = await runningAgentPid(sc);
  expect(alive(pid)).toBe(true);

  // 同一进程里再建一个：在建进程管理器、清理残留进程之前就被拦下。
  const spy: Spy = { cleanupLeftovers: 0, factory: 0, logger: null };
  let err: unknown = null;
  try {
    bareApp(sc.dataDir, { processManager: spyingProcessManager(spy) });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(InstanceLockedError);
  expect((err as InstanceLockedError).holder?.pid).toBe(process.pid);
  expect(spy).toMatchObject({ factory: 0, cleanupLeftovers: 0 });

  // 另起一个真的进程跑 main.ts：非零退出，说清楚是哪个进程占着。
  const r = await runMain(sc.dataDir, sc.root);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("OpenDots 没有启动");
  expect(r.stderr).toContain(`已经有一个 OpenDots 在用：进程 ${process.pid}`);
  expect(r.stderr).not.toContain("    at ");

  // 第一个实例的 Agent 进程还在，记录也没被改。
  expect(alive(pid)).toBe(true);
  expect(sc.find("processes", { status: "running" }).map((p) => p.pid)).toEqual([pid]);
  expect(sc.find("agents")[0]?.status).toBe("running");
  // 启动失败也记进日志文件。
  const logs = join(sc.dataDir, "logs");
  const text = readdirSync(logs)
    .filter((n) => n.startsWith("opendots-"))
    .map((n) => readFileSync(join(logs, n), "utf8"))
    .join("");
  expect(text).toContain("启动失败");
  expect(text).toContain("InstanceLockedError");

  // 正常关闭后锁就放了：对同一个数据目录重新启动没问题。
  s = await sc.restart();
  expect(s.find("agents")[0]?.status).not.toBe("running");
});

test("场景 37：Node 版本太低时不启动，残留进程也不清理；/system 照样报告", async () => {
  const root = tempRoot();
  const spy: Spy = { cleanupLeftovers: 0, factory: 0, logger: null };
  const app = bareApp(join(root, "data"), { processManager: spyingProcessManager(spy), selfCheck: { nodeVersion: "24.14.0" } });
  const err = await app.start().then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(StartupCheckError);
  expect((err as StartupCheckError).problems).toEqual(["需要 Node 24.15 以上，当前是 24.14.0"]);
  expect(spy.cleanupLeftovers).toBe(0);
  expect(app.store.lastSequence()).toBe(0);
  const info = await app.systemInfo();
  expect(info.checks.node).toEqual({ version: "24.14.0", ok: false });
  expect(info.checks.sqlite.fts5).toBe(true);
  expect(info.checks.git.ok).toBe(true);
  // 没启动起来的服务也能正常关掉，关掉后锁就放了。
  await app.stop();
  apps.splice(apps.indexOf(app), 1);
  const again = bareApp(join(root, "data"));
  await again.start();
  expect((await again.systemInfo()).checks.node.ok).toBe(true);
});

test.runIf(process.platform === "linux")("场景 37：main.ts 启动自检没通过：日志文件里记下具体原因（服务关掉之前写，不是“脱敏失败”）", async () => {
  const root = tempRoot();
  const dataDir = join(root, "data");
  // PATH 指向一个空目录：找不到 git，自检不通过。主密钥按 HOME 放在临时目录里。
  const emptyBin = join(root, "bin");
  mkdirSync(emptyBin);
  const r = await runMain(dataDir, root, emptyBin);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("OpenDots 没有启动");
  expect(r.stderr).toContain("git 不可用");
  const logs = join(dataDir, "logs");
  const lines = readdirSync(logs)
    .filter((n) => n.startsWith("opendots-"))
    .flatMap((n) => readFileSync(join(logs, n), "utf8").trim().split("\n"))
    .map((l) => JSON.parse(l) as { level: string; msg: string; meta?: { error?: { name: string; message: string } } });
  const failed = lines.filter((l) => l.msg === "启动失败");
  // 只写一次。
  expect(failed).toHaveLength(1);
  expect(failed[0]!.level).toBe("error");
  expect(failed[0]!.meta?.error?.name).toBe("StartupCheckError");
  expect(failed[0]!.meta?.error?.message).toContain("git 不可用");
  expect(JSON.stringify(lines)).not.toContain("脱敏失败");
});

test("场景 37：git 低于 2.38 时不启动", async () => {
  const root = tempRoot();
  const spy: Spy = { cleanupLeftovers: 0, factory: 0, logger: null };
  const app = bareApp(join(root, "data"), { processManager: spyingProcessManager(spy, "2.30.1") });
  await expect(app.start()).rejects.toThrow(/启动自检没有通过：\n {2}- git 不可用：需要 git 2\.38 以上，当前是 2\.30\.1/);
  expect(spy.cleanupLeftovers).toBe(0);
  expect((await app.systemInfo()).checks.git).toEqual({ version: "需要 git 2.38 以上，当前是 2.30.1", ok: false });
});

test("场景 37：交给各模块的日志先脱敏，再写进 logs/opendots-<日期>.log", async () => {
  const root = tempRoot();
  const dataDir = join(root, "data");
  const logsDir = join(dataDir, "logs");
  const spy: Spy = { cleanupLeftovers: 0, factory: 0, logger: null };
  s = await Scenario.create({ dataDir, app: { logger: createFileLogger({ dir: logsDir, console: null }), processManager: spyingProcessManager(spy) } });
  const sc = s;
  const SECRET = "sk-live-S33-0123456789abcdef";
  await sc.run("user", { type: "secret.put", payload: { name: "OPENAI_API_KEY", ...sc.app.vault.encrypt(SECRET) } });
  // 模拟一个模块把带密钥的错误写进日志（比如上游把请求头原样放进错误信息）。
  spy.logger!.error(`上游拒绝：Bearer ${SECRET}`, { error: new Error(`401 ${SECRET}`), header: SECRET });
  const files = readdirSync(logsDir).filter((n) => /^opendots-\d{4}-\d{2}-\d{2}\.log$/.test(n));
  expect(files).toHaveLength(1);
  const text = readFileSync(join(logsDir, files[0]!), "utf8");
  const last = JSON.parse(text.trim().split("\n").at(-1)!) as { level: string; msg: string; meta: { error: { message: string; stack: string }; header: string } };
  expect(last.level).toBe("error");
  expect(last.msg).toBe("上游拒绝：Bearer ‹secret:OPENAI_API_KEY›");
  expect(last.meta.error.message).toBe("401 ‹secret:OPENAI_API_KEY›");
  expect(last.meta.header).toBe("‹secret:OPENAI_API_KEY›");
  expect(text).not.toContain(SECRET);
  expect(existsSync(join(dataDir, "instance.json"))).toBe(true);
});
