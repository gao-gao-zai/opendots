// SPDX-License-Identifier: GPL-3.0-or-later
// 命令行入口：node packages/server/src/main.ts
// 数据目录取 OPENDOTS_DATA_DIR（默认 ~/.opendots，D-129），端口取 OPENDOTS_PORT（默认 7787）。
// 主密钥文件取 OPENDOTS_MASTER_KEY_FILE，默认放在系统的配置目录里（按数据目录区分），和数据目录分开（D-78 第 2 点）。
// 日志写到 <数据目录>/logs/（同时打到终端）；没接住的异常写崩溃日志后以非零退出码退出。
// 里程碑 5（m5-spec 10.3 第 8 步）：一个进程里可以先后跑多个服务（runtime/service-loop.ts）：搬家后在同一个进程里用新目录重启，
// 端口不变，日志文件、崩溃日志跟着换到新目录。口令模式下启动后先锁定，在网页上解锁（m5-spec 9.9）。
// 里程碑 6（m6-spec 4.5）：控制通道最先建好，所以 control/early.ts 必须是第一个 import（它在别的模块的顶层代码之前跑）。
// 托盘起服务时带 --control-stdio：stdout 只走协议（hello 之后是 state、ack、open.url……，退出前 fatal 或 bye），console 改走 stderr，
// stdin 读托盘的消息（读到结束就正常关闭）；不读 p 回车、不自动打印配对链接。不带这个参数时一切照旧（不变量 12），
// 唯一的例外是端口被占改成只打印原因、不打调用栈。
// 登录时自启（m6-spec 6.4，v0.6，E 块）：控制通道在定数据目录之前就开始读 stdin，托盘的 hello 带 firstRun（安装程序的勾选框）的，
// 不等自检、数据目录、开库就照它设置；要以 fatal 退出时先等它推完 autostart.status，最多等 3 秒（control/autostart-flow.ts）。
import { earlyControl } from "./control/early.ts";
// `--version`（m6-spec 3.2 第 7 步）：打印版本号就退出，在下面定数据目录之前（cli/version-flag.ts）；带 --control-stdio 时不认。
import "./cli/version-flag.ts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import type { ControlByeReason } from "@opendots/contracts";
import { createOpenDots, VERSION, type OpenDots } from "./app.ts";
import { ControlChannel, type ControlLog } from "./control/channel.ts";
import { badEnvFailure, fatalExitCode, startupFailure, type StartupFailure } from "./control/fatal.ts";
import { registerServiceHandlers, type TrayServices } from "./control/handlers.ts";
import { installTrayLink } from "./control/link.ts";
import { readControlState, StateReporter, watchService } from "./control/state.ts";
import { layout } from "./runtime/layout.ts";
import { resolvePaths } from "./runtime/basics.ts";
import { defaultMasterKeyFile, MASTER_KEY_ENV, masterKeyConfigDir } from "./runtime/master-key.ts";
import type { DataDirSource } from "./runtime/data-dir/location.ts";
import { nextRoundSource, resolveStartupDataDir } from "./runtime/data-dir/startup.ts";
import { installCrashHandlers } from "./runtime/crash-log.ts";
import { createFileLogger, type FileLogger } from "./runtime/file-logger.ts";
import { runServiceLoop } from "./runtime/service-loop.ts";

const DEFAULT_PORT = 7787;

/** OPENDOTS_PORT；不是有效的端口时返回 bad_env 的失败（退出码 2）。 */
function portFromEnv(): number | StartupFailure {
  const raw = process.env.OPENDOTS_PORT;
  if (!raw) return DEFAULT_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return badEnvFailure(raw);
  return n;
}

let appRef: OpenDots | null = null;
// 晚绑定：服务建好之后才有密钥库；锁定时没有任何密钥值，原样返回。
const redact = (t: string) => (appRef ? appRef.vault.redactText(t) : t);

// ---------- 退出（m6-spec 4.5）：控制模式下先发 fatal 或 bye，等它送达再退出（POSIX 上写管道是异步的，直接 exit 会丢） ----------

/** 控制通道（带 --control-stdio 时，下面建）；不带时为 null。 */
let control: ControlChannel | null = null;
/** 控制通道的 state（带 --control-stdio 时）。 */
let reporter: StateReporter | null = null;
/** 第一次要求关闭的原因（控制模式下 bye 带它）。 */
let byeReason: ControlByeReason | null = null;

/** 跟着控制通道的配对、通知、自启转发（带 --control-stdio 时，m6-spec 5.6、5.8、6.3）。下面在定数据目录之前就建好。 */
let tray: TrayServices | null = null;

/** 已知的启动失败：控制模式下发 fatal {code, message}，等送达，再以 1（bad_env 是 2）退出。原因由调用方打到终端。 */
async function exitWithFatal(f: StartupFailure): Promise<never> {
  reporter?.stop();
  // 托盘 hello 里的 firstRun（安装程序的勾选框）先做完、推完 autostart.status，最多等 3 秒（m6-spec 6.4，v0.6）：
  // 没装 git 的第一次启动，你点"退出"去装 Git，勾选框的值也已经设好了
  await tray?.autostart.beforeExit();
  if (control) await control.finish({ t: "fatal", code: f.code, message: f.message });
  else if (earlyControl) {
    earlyControl.send({ t: "fatal", code: f.code, message: f.message });
    await earlyControl.flush();
  }
  process.exit(fatalExitCode(f.code));
}

/** 正常关闭（或关闭时出错）以后：控制模式下发 bye {reason}，等送达再退出。 */
async function exitWithBye(code: number): Promise<never> {
  reporter?.stop();
  // 启动那一两秒里就要关的（托盘点了退出）：firstRun 也先做完，最多等 3 秒（同上）
  await tray?.autostart.beforeExit();
  if (control) await control.finish({ t: "bye", reason: byeReason ?? "exit" });
  process.exit(code);
}

/** 顶层定数据目录时的已知失败：只打印原因（不打调用栈），控制模式下发 fatal。不认识的照旧抛出去。 */
async function failStartup(e: unknown): Promise<never> {
  const known = startupFailure(e);
  if (!known) throw e;
  console.error(`OpenDots 没有启动：${known.message}`);
  return exitWithFatal(known);
}

// ---------- 控制通道的读这一半（带 --control-stdio 时，m6-spec 4.5、5.3）：在定数据目录之前就建好、开始读 stdin ----------
// 托盘的 hello 带 firstRun 时要在自检、定数据目录、开库之前就处理（m6-spec 6.4，v0.6），数据目录有问题、要以 fatal 退出时也处理得了。
// 关闭请求（shutdown）、托盘没了（EOF）在下面装好关闭的流程以后再挂。定数据目录（补完、回滚没做完的搬家）可能要一会儿，
// 这中间来的 shutdown（你点了退出、注销、升级时的 --quit）由通道先记下，ch.on("shutdown") 挂上时马上交给它，照常关闭、发 bye
// （channel.ts）；EOF 由通道记着状态，后挂的 onEnd 也会被调用。

/** 日志文件定下来之前（数据目录还没定），通道的日志只打到 stderr（console 已经改走 stderr）。 */
let channelLogger: FileLogger | null = null;
/** 通道的日志：写日志文件，同时打到 stderr。日志跟着这一轮的数据目录走，所以每次现取。 */
const controlLog: ControlLog = {
  info: (msg, extra) => (channelLogger ? channelLogger.info(msg, extra) : console.error(msg, extra ?? "")),
  warn: (msg, extra) => (channelLogger ? channelLogger.warn(msg, extra) : console.error(msg, extra ?? "")),
  error: (msg, extra) => (channelLogger ? channelLogger.error(msg, extra) : console.error(msg, extra ?? "")),
};
if (earlyControl) {
  const ch = new ControlChannel(earlyControl, { log: () => controlLog });
  control = ch;
  tray = registerServiceHandlers(ch, { app: () => appRef, log: controlLog });
  // HTTP 层每一轮都重建，配对页、/autostart、事件流的计数每个请求现取（control/link.ts）
  installTrayLink(tray.link);
  ch.start(process.stdin);
}

// 数据目录（m5-spec 10.1，E2）：先按搬家记录补完或回滚没做完的搬家，再按 OPENDOTS_DATA_DIR → 指针 → 默认定下来，
// 确认能在上面启动（没有 MOVED-TO.json、RELOCATING.json）。日志还没地方写：只打到终端。
// 控制模式下失败时先发 fatal、等它送达（要等，所以是顶层 await）。
const configDir = masterKeyConfigDir();
const initial = await (async () => {
  try {
    return resolveStartupDataDir({ env: process.env, home: homedir(), configDir, log: (msg, extra) => console.log(msg, extra ?? "") });
  } catch (e) {
    return failStartup(e);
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
channelLogger = logger;

function useLogsDir(dir: string): void {
  if (dir === logsDir) return;
  logsDir = dir;
  uninstallCrash();
  uninstallCrash = installCrashHandlers({ dir, redact, version: VERSION });
  logger = createFileLogger({ dir, redact });
  fileLog = createFileLogger({ dir, redact, console: null });
  channelLogger = logger;
}

/** 启动失败已经写进日志文件了（服务关掉之前写的），外面不再写一遍。 */
let startupFailureLogged = false;

// 关闭：信号（Ctrl-C、SIGTERM、关终端窗口的 SIGHUP）、托盘的 shutdown、stdin 读到结束、服务自己要退出，都走 beginShutdown，只关一次。
// 在启动之前就装上，启动途中按 Ctrl-C、托盘要关也能收干净。
let resolveShutdown!: (signal: string) => void;
const shutdown = new Promise<string>((r) => (resolveShutdown = r));
let shuttingDown = false;
/** 第一次要求关闭时的说明（同 shutdown resolve 的值）：同步可查，循环第一轮建服务之前要马上看得到（runtime/service-loop.ts）。 */
let shutdownLabel: string | null = null;
/** 开始正常关闭；已经在关闭了返回 false（不重复关）。设关闭标记：之后 state.phase 报 stopping（m6-spec 4.8）。 */
function beginShutdown(reason: ControlByeReason, label: string): boolean {
  if (shuttingDown) return false;
  shuttingDown = true;
  shutdownLabel = label;
  byeReason = reason;
  resolveShutdown(label);
  reporter?.poke();
  return true;
}
function onSignal(signal: string): void {
  if (shuttingDown) {
    // SIGHUP（关终端窗口）只关一次，第二次不强退（m6-spec 4.5）；Ctrl-C、SIGTERM 照旧：再来一次强制退出
    if (signal === "SIGHUP") {
      fileLog.info("又收到 SIGHUP，已经在关闭了");
      return;
    }
    console.log("强制退出。");
    process.exit(1);
  }
  console.log(`收到 ${signal}，正在关闭（再按一次 Ctrl-C 强制退出）……`);
  fileLog.info(`收到 ${signal}，正在关闭`);
  beginShutdown("signal", signal);
}
process.on("SIGINT", () => onSignal("SIGINT"));
process.on("SIGTERM", () => onSignal("SIGTERM"));
process.on("SIGHUP", () => onSignal("SIGHUP"));

// ---------- 控制通道的关闭和 state（带 --control-stdio 时，m6-spec 4.5、4.8、5.3） ----------

/** 这一轮服务的订阅（关口、总线、托盘通知），换一轮时取消。 */
let unwatch: (() => void) | null = null;
if (control && tray) {
  const ch = control;
  const services = tray;
  ch.on("shutdown", (m) => {
    if (beginShutdown("tray", `托盘要求关闭（${m.reason}）`)) {
      console.log(`托盘要求关闭（${m.reason}），正在关闭……`);
      fileLog.info("托盘要求关闭", { reason: m.reason });
    } else fileLog.info("托盘又要求关闭，已经在关闭了", { reason: m.reason });
  });
  // 托盘没了（被杀、崩了）：stdin 读到结束，或者写 stdout 时 EPIPE。照收到关闭请求一样正常关掉，不留孤儿进程
  ch.onEnd((cause) => {
    if (beginShutdown("eof", "托盘没了")) {
      console.log("托盘没了（stdin 读到结束），正在关闭……");
      fileLog.info("托盘没了，正在关闭", { cause });
    }
  });
  reporter = new StateReporter({
    read: (previous) => readControlState({ app: appRef, closing: shuttingDown, version: VERSION, previous }),
    send: (state) => {
      ch.send({ t: "state", ...state });
      // 进入 locked 时发一条"已锁定"的气泡（m6-spec 5.8、场景 163）
      services.noteState(state);
    },
  });
}

async function main(): Promise<void> {
  const port = portFromEnv();
  if (typeof port !== "number") {
    // 和以前一样只打这一行（不带"OpenDots 没有启动："），退出码 2
    console.error(port.message);
    return exitWithFatal(port);
  }
  // 网页目录问 layout（m6-spec 4.1）：开发时是 packages/web/dist，打包后是 app/web。
  const webDist = layout().webDir;
  const staticDir = existsSync(webDist) ? webDist : null;

  // 配对链接只打印在终端里，不写进日志（7.4）。控制模式下不打印（配对码不进 stderr，m6-spec 4.5）。
  const printPairing = () => {
    if (!appRef?.pairing || control) return;
    console.log(`\n配对链接（5 分钟内有效，只能用一次）：\n  ${appRef.pairing.issue()}\n`);
  };
  let stdinHooked = false;
  // 第一轮用 OPENDOTS_PORT（0 表示随便找一个）；重启时用上一轮实际监听的端口，网页自动重连
  let currentPort = port;

  await runServiceLoop<OpenDots>({
    initial: { dataDir: initialPaths.dataDir, masterKeyFile: initialPaths.masterKeyFile },
    masterKeyFileFor: (dir) => defaultMasterKeyFile(dir),
    shutdown,
    // 启动途中要关（m6-spec 4.5）：托盘一起服务就发的 shutdown 在关闭的流程装好时就交过来了，那时 shutdown 已经 resolve
    shutdownRequested: () => shutdownLabel,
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
          // confirm_move 选"不是"、搬家出了收拾不了的意外：照收到信号一样关掉服务退出（控制模式下 bye 的 reason 是 exit）
          requestExit: (reason) => {
            if (!beginShutdown("exit", reason)) return;
            console.log(`${reason}，正在关闭……`);
            fileLog.info("退出", { reason });
          },
        },
        // GET /system 的 tray（m6-spec 10.1）：带 --control-stdio 时看控制通道；不带是没有托盘
        ...(tray ? { trayInfo: tray.trayInfo } : {}),
      });
      appRef = app;
      // 同进程重启（搬家、搬家失败原地重启）：控制通道不跟着重建，换订阅、重发 state（新一轮从 starting 开始）
      if (reporter) {
        unwatch?.();
        const r = reporter;
        const offState = watchService(app, () => r.poke());
        // 托盘气泡：这一轮的总线（事件提交以后，不是回放）；库里已有的待处理、未读的算已经知道的
        const offNotify = tray?.attach(app) ?? null;
        unwatch = () => {
          offState();
          offNotify?.();
        };
        r.poke();
      }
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
      // 第一轮启动以后才开始发 state：之前的已知失败只发 fatal（stdout 上 hello 之后没有别的，场景 166）
      reporter?.arm();
      reporter?.poke();
      // 控制模式下：不自动打印配对链接（配对码不进 stderr 和日志），stdin 是协议，不读 p 回车（m6-spec 4.5）。
      // 配对由托盘要（"打开"、"配对新的浏览器"），经协议给不带码的配对页地址，在托盘里核对 6 位数字（control/handlers.ts，第 5.6 节）。
      if (control) return;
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
    // 启动被关闭请求打断（第 1～4 步做完了，第 6 步没做或者停在了检查点，m6-spec 4.5）：不写"已启动"、不报 open；
    // 之前没发过 state 的从这里开始发，报 stopping（关口已经是 quiesced）。场景 166 的"hello 之后只有 fatal"说的是已知失败，不受影响
    onInterrupted: (app, round, signal) => {
      fileLog.info("启动途中要关闭，不再接着启动", { round: round.round, signal, port: app.http?.port ?? null });
      reporter?.arm();
      reporter?.poke();
    },
    onStartFailed: (_app, e) => {
      // 先写日志再关：关掉之后数据库也关了，脱敏要读密钥库会失败，整条记录只剩"脱敏失败"，启动失败的原因就丢了。
      fileLog.error("启动失败", { error: e });
      startupFailureLogged = true;
    },
    onRestart: (req) => console.log(`正在重启（${req.reason}）……`),
    onAfterStopError: (e) => fileLog.warn("重启前的收尾出错", { error: e }),
  });
  unwatch?.();
  await exitWithBye(0);
}

main().catch(async (e: unknown) => {
  if (shuttingDown) {
    console.error("关闭时出错：", e);
    // 关闭是要求过的：控制模式下照样说一声 bye（退出码 1，托盘看 stderr 的最后几行）
    await exitWithBye(1);
  }
  const known = startupFailure(e);
  if (!startupFailureLogged) fileLog.error("启动失败", { error: e });
  if (known) {
    console.error(`OpenDots 没有启动：${known.message}`);
    await exitWithFatal(known);
  }
  console.error("OpenDots 启动失败：", e);
  // 不认识的失败：没有 fatal（code 只有表里那几种），托盘看退出码和 stderr 的最后几行
  reporter?.stop();
  // firstRun 照样先做完，最多等 3 秒（同 exitWithFatal）
  await tray?.autostart.beforeExit();
  if (earlyControl) await earlyControl.flush();
  process.exit(1);
});
