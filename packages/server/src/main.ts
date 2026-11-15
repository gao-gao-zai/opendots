// SPDX-License-Identifier: GPL-3.0-or-later
// 命令行入口：node packages/server/src/main.ts
// 数据目录取 OPENDOTS_DATA_DIR（默认 ~/.opendots，D-129），端口取 OPENDOTS_PORT（默认 7787）。
// 主密钥文件取 OPENDOTS_MASTER_KEY_FILE，默认放在系统的配置目录里（按数据目录区分），和数据目录分开（D-78 第 2 点）。
// 日志写到 <数据目录>/logs/（同时打到终端）；没接住的异常写崩溃日志后以非零退出码退出。
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createOpenDots, VERSION, type OpenDots } from "./app.ts";
import { resolvePaths } from "./runtime/basics.ts";
import { defaultDataDir, defaultMasterKeyFile, MasterKeyConflictError, MasterKeyMissingError } from "./runtime/master-key.ts";
import { installCrashHandlers } from "./runtime/crash-log.ts";
import { createFileLogger } from "./runtime/file-logger.ts";
import { InstanceLockedError } from "./runtime/instance-lock.ts";
import { StartupCheckError } from "./runtime/self-check.ts";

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

/** 已知的启动失败（数据目录被占用、自检没通过、主密钥冲突或不见了）：只打印原因，不打印调用栈。 */
function startupFailure(e: unknown): string | null {
  if (e instanceof InstanceLockedError || e instanceof StartupCheckError || e instanceof MasterKeyConflictError || e instanceof MasterKeyMissingError) return e.message;
  return null;
}

const dataDir = process.env.OPENDOTS_DATA_DIR || defaultDataDir();
const paths = resolvePaths(dataDir, defaultMasterKeyFile(dataDir));
let appRef: OpenDots | null = null;
// 晚绑定：服务建好之后才有密钥库。
const redact = (t: string) => (appRef ? appRef.vault.redactText(t) : t);
installCrashHandlers({ dir: paths.logsDir, redact, version: VERSION });
/** 服务自己的日志：文件 + 终端。 */
const logger = createFileLogger({ dir: paths.logsDir, redact });
/** 启动、关闭这类记录：终端上已经有给人看的提示，这里只写文件。 */
const fileLog = createFileLogger({ dir: paths.logsDir, redact, console: null });

/** main() 里已经把启动失败写进日志文件了（服务关掉之前写的），外面不再写一遍。 */
let startupFailureLogged = false;

/** 启动到一半失败时尽量收干净（已经起来的子进程不能留着没人管），最多等 10 秒。 */
async function stopQuietly(app: OpenDots): Promise<void> {
  await Promise.race([app.stop().catch(() => {}), new Promise((r) => setTimeout(r, 10_000).unref())]);
}

async function main(): Promise<void> {
  const port = portFromEnv();
  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const staticDir = existsSync(webDist) ? webDist : null;
  const app = createOpenDots({ dataDir: paths.dataDir, masterKeyFile: paths.masterKeyFile, port, staticDir, logger });
  appRef = app;
  try {
    await app.start();
  } catch (e) {
    // 先写日志再关：关掉之后数据库也关了，脱敏要读密钥库会失败，整条记录只剩"脱敏失败"，启动失败的原因就丢了。
    fileLog.error("启动失败", { error: e });
    startupFailureLogged = true;
    await stopQuietly(app);
    throw e;
  }
  fileLog.info("OpenDots 已启动", { version: VERSION, port: app.http?.port ?? null, pid: process.pid });
  console.log(`OpenDots ${VERSION} 已启动：http://127.0.0.1:${app.http?.port ?? null}`);
  console.log(`数据目录：${app.paths.dataDir}`);
  console.log(`主密钥文件：${app.paths.masterKeyFile}`);
  if (!staticDir) console.log("还没有构建网页：先运行 pnpm build:web。");

  // 配对链接只打印在终端里，不写进日志（7.4）。还没有配对过的，启动时直接给一个。
  const printPairing = () => {
    if (!app.pairing) return;
    console.log(`\n配对链接（5 分钟内有效，只能用一次）：\n  ${app.pairing.issue()}\n`);
  };
  if (app.webSessions.activeCount(app.clock.now()) === 0) printPairing();
  if (process.stdin.isTTY) {
    console.log("输入 p 回车生成新的配对链接；Ctrl-C 退出。");
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (line.trim().toLowerCase() === "p") printPairing();
    });
  }

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) {
      console.log("强制退出。");
      process.exit(1);
    }
    stopping = true;
    console.log(`收到 ${signal}，正在关闭（再按一次 Ctrl-C 强制退出）……`);
    fileLog.info(`收到 ${signal}，正在关闭`);
    try {
      await app.stop();
      process.exit(0);
    } catch (e) {
      console.error("关闭时出错：", e);
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((e: unknown) => {
  const known = startupFailure(e);
  if (!startupFailureLogged) fileLog.error("启动失败", { error: e });
  if (known) console.error(`OpenDots 没有启动：${known}`);
  else console.error("OpenDots 启动失败：", e);
  process.exit(1);
});
