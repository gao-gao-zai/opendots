// SPDX-License-Identifier: GPL-3.0-or-later
// 命令行入口：node packages/server/src/main.ts
// 数据目录取 OPENDOTS_DATA_DIR（默认 ~/.opendots，D-129），端口取 OPENDOTS_PORT（默认 7787）。
// 主密钥文件取 OPENDOTS_MASTER_KEY_FILE，默认放在系统的配置目录里（按数据目录区分），和数据目录分开（D-78 第 2 点）。
// 日志写到 <数据目录>/logs/（同时打到终端）；没接住的异常写崩溃日志后以非零退出码退出。
// 里程碑 5（m5-spec 10.3 第 8 步）：一个进程里可以先后跑多个服务（runtime/service-loop.ts）：搬家后在同一个进程里用新目录重启，
// 端口不变，日志文件、崩溃日志跟着换到新目录。口令模式下启动后先锁定，在网页上解锁（m5-spec 9.9）。
// 里程碑 6（m6-spec 4.5）：控制通道最先建好，所以 control/early.ts 必须是第一个 import（它在别的模块的顶层代码之前跑）。
import "./control/early.ts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { createOpenDots, VERSION, type OpenDots } from "./app.ts";
import { layout } from "./runtime/layout.ts";
import { resolvePaths } from "./runtime/basics.ts";
import { defaultMasterKeyFile, MASTER_KEY_ENV, masterKeyConfigDir, MasterKeyConflictError, MasterKeyMissingError } from "./runtime/master-key.ts";
import { KeyPlacementConflict } from "./runtime/data-dir/keys.ts";
import { DataDirStartupError, type DataDirSource } from "./runtime/data-dir/location.ts";
import { nextRoundSource, resolveStartupDataDir } from "./runtime/data-dir/startup.ts";
import { installCrashHandlers } from "./runtime/crash-log.ts";
import { createFileLogger, type FileLogger } from "./runtime/file-logger.ts";
import { InstanceLockedError } from "./runtime/instance-lock.ts";
import { StartupCheckError } from "./runtime/self-check.ts";
import { runServiceLoop } from "./runtime/service-loop.ts";
import { VaultStateError } from "./secrets/errors.ts";

const DEFAULT_PORT = 7787;

function portFromEnv(): number {
  const raw = process.env.OPENDOTS_PORT;
  if (!raw) return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    console.error(`OPENDOTS_PORT 不是有效的端口：${raw}`);
    process.exit(2);
  }
  return n;
}

/** 已知的启动失败（数据目录被占用、自检没通过、主密钥冲突或不见了、主密钥编号对不上）：只打印原因，不打印调用栈。 */
function startupFailure(e: unknown): string | null {
  if (e instanceof InstanceLockedError || e instanceof StartupCheckError || e instanceof MasterKeyConflictError || e instanceof MasterKeyMissingError) return e.message;
  if (e instanceof DataDirStartupError || e instanceof KeyPlacementConflict) return e.message;
  if (e instanceof VaultStateError) return e.message;
  if (e instanceof Error && e.name === "VaultKeyMismatchError") return e.message;
  return null;
}

let appRef: OpenDots | null = null;
// 晚绑定：服务建好之后才有密钥库；锁定时没有任何密钥值，原样返回。
const redact = (t: string) => (appRef ? appRef.vault.redactText(t) : t);

// 数据目录（m5-spec 10.1，E2）：先按搬家记录补完或回滚没做完的搬家，再按 OPENDOTS_DATA_DIR → 指针 → 默认定下来，
// 确认能在上面启动（没有 MOVED-TO.json、RELOCATING.json）。日志还没地方写：只打到终端。
const configDir = masterKeyConfigDir();
const initial = (() => {
  try {
    return resolveStartupDataDir({ env: process.env, home: homedir(), configDir, log: (msg, extra) => console.log(msg, extra ?? "") });
  } catch (e) {
    const known = startupFailure(e);
    if (!known) throw e;
    console.error(`OpenDots 没有启动：${known}`);
    process.exit(1);
  }
})();
const initialDataDir = initial.dataDir;
const initialPaths = resolvePaths(initialDataDir, defaultMasterKeyFile(initialDataDir));
/** 这一轮的数据目录从哪来：搬家后同进程重启到新目录的，是指针。 */
let currentSource: DataDirSource = initial.source;
let currentDataDir = initialDataDir;

/** 日志跟着这一轮的数据目录走（m5-spec 10.3 第 8 步）。 */
let uninstallCrash = installCrashHandlers({ dir: initialPaths.logsDir, redact, version: VERSION });
let logger: FileLogger = createFileLogger({ dir: initialPaths.logsDir, redact });
/** 启动、关闭这类记录：终端上已经有给人看的提示，这里只写文件。 */
let fileLog: FileLogger = createFileLogger({ dir: initialPaths.logsDir, redact, console: null });
let logsDir = initialPaths.logsDir;

function useLogsDir(dir: string): void {
  if (dir === logsDir) return;
  logsDir = dir;
  uninstallCrash();
  uninstallCrash = installCrashHandlers({ dir, redact, version: VERSION });
  logger = createFileLogger({ dir, redact });
  fileLog = createFileLogger({ dir, redact, console: null });
}

/** 启动失败已经写进日志文件了（服务关掉之前写的），外面不再写一遍。 */
let startupFailureLogged = false;

// 关闭信号：第一次正常关闭，再按一次强制退出。在启动之前就装上，启动途中按 Ctrl-C 也能收干净。
let resolveShutdown!: (signal: string) => void;
const shutdown = new Promise<string>((r) => (resolveShutdown = r));
let shuttingDown = false;
function onSignal(signal: string): void {
  if (shuttingDown) {
    console.log("强制退出。");
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`收到 ${signal}，正在关闭（再按一次 Ctrl-C 强制退出）……`);
  fileLog.info(`收到 ${signal}，正在关闭`);
  resolveShutdown(signal);
}
process.on("SIGINT", () => onSignal("SIGINT"));
process.on("SIGTERM", () => onSignal("SIGTERM"));

async function main(): Promise<void> {
  const port = portFromEnv();
  // 网页目录问 layout（m6-spec 4.1）：开发时是 packages/web/dist，打包后是 app/web。
  const webDist = layout().webDir;
  const staticDir = existsSync(webDist) ? webDist : null;

  // 配对链接只打印在终端里，不写进日志（7.4）。
  const printPairing = () => {
    if (!appRef?.pairing) return;
    console.log(`\n配对链接（5 分钟内有效，只能用一次）：\n  ${appRef.pairing.issue()}\n`);
  };
  let stdinHooked = false;
  // 第一轮用 OPENDOTS_PORT（0 表示随便找一个）；重启时用上一轮实际监听的端口，网页自动重连
  let currentPort = port;

  await runServiceLoop<OpenDots>({
    initial: { dataDir: initialPaths.dataDir, masterKeyFile: initialPaths.masterKeyFile },
    masterKeyFileFor: (dir) => defaultMasterKeyFile(dir),
    shutdown,
    create: (round) => {
      useLogsDir(resolvePaths(round.dataDir, round.masterKeyFile).logsDir);
      if (round.round > 0) fileLog.info("同进程重启", { reason: round.reason, dataDir: round.dataDir });
      currentSource = nextRoundSource({ source: currentSource, dataDir: currentDataDir }, round.dataDir, process.env, process.platform);
      currentDataDir = round.dataDir;
      const app = createOpenDots({
        dataDir: round.dataDir,
        masterKeyFile: round.masterKeyFile,
        port: currentPort,
        staticDir,
        logger,
        unlockedKey: round.unlockedKey,
        dataDirContext: {
          configDir,
          source: currentSource,
          masterKeyFileFor: (dir) => defaultMasterKeyFile(dir),
          masterKeyFromEnv: !!process.env[MASTER_KEY_ENV],
          // confirm_move 选"不是"、搬家出了收拾不了的意外：照收到信号一样关掉服务退出
          requestExit: (reason) => {
            if (shuttingDown) return;
            shuttingDown = true;
            console.log(`${reason}，正在关闭……`);
            fileLog.info("退出", { reason });
            resolveShutdown(reason);
          },
        },
      });
      appRef = app;
      return app;
    },
    onStarted: (app, round) => {
      if (app.http) currentPort = app.http.port;
      fileLog.info(round.round === 0 ? "OpenDots 已启动" : "OpenDots 已重启", { version: VERSION, port: app.http?.port ?? null, pid: process.pid, gate: app.gate() });
      console.log(`OpenDots ${VERSION} ${round.round === 0 ? "已启动" : "已重启"}：http://127.0.0.1:${app.http?.port ?? null}`);
      console.log(`数据目录：${app.paths.dataDir}`);
      console.log(`主密钥文件：${app.paths.masterKeyFile}`);
      if (app.gate() === "locked") console.log("已锁定，请在网页上输入口令。");
      if (!staticDir) console.log("还没有构建网页：先运行 pnpm build:web。");
      // 还没有配对过的，启动时直接给一个。
      if (app.webSessions.activeCount(app.clock.now()) === 0) printPairing();
      if (process.stdin.isTTY && !stdinHooked) {
        stdinHooked = true;
        console.log("输入 p 回车生成新的配对链接；Ctrl-C 退出。");
        const rl = createInterface({ input: process.stdin });
        rl.on("line", (line) => {
          if (line.trim().toLowerCase() === "p") printPairing();
        });
      }
    },
    onStartFailed: (_app, e) => {
      // 先写日志再关：关掉之后数据库也关了，脱敏要读密钥库会失败，整条记录只剩"脱敏失败"，启动失败的原因就丢了。
      fileLog.error("启动失败", { error: e });
      startupFailureLogged = true;
    },
    onRestart: (req) => console.log(`正在重启（${req.reason}）……`),
    onAfterStopError: (e) => fileLog.warn("重启前的收尾出错", { error: e }),
  });
  process.exit(0);
}

main().catch((e: unknown) => {
  if (shuttingDown) {
    console.error("关闭时出错：", e);
    process.exit(1);
  }
  const known = startupFailure(e);
  if (!startupFailureLogged) fileLog.error("启动失败", { error: e });
  if (known) console.error(`OpenDots 没有启动：${known}`);
  else console.error("OpenDots 启动失败：", e);
  process.exit(1);
});
