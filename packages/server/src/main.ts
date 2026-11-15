// SPDX-License-Identifier: GPL-3.0-or-later
// 命令行入口：node packages/server/src/main.ts
// 数据目录取 OPENDOTS_DATA_DIR（默认 ~/.opendots，D-129），端口取 OPENDOTS_PORT（默认 7787）。
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createOpenDots } from "./app.ts";
import { resolvePaths } from "./runtime/basics.ts";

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

async function main(): Promise<void> {
  const paths = resolvePaths();
  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  const staticDir = existsSync(webDist) ? webDist : null;
  const app = createOpenDots({ dataDir: paths.dataDir, port: portFromEnv(), staticDir });
  await app.start();
  const port = app.http?.port ?? null;
  console.log(`OpenDots ${process.env.npm_package_version ?? "0.1.0"} 已启动：http://127.0.0.1:${port}`);
  console.log(`数据目录：${app.paths.dataDir}`);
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
  console.error("OpenDots 启动失败：", e);
  process.exit(1);
});
