// SPDX-License-Identifier: GPL-3.0-or-later
// 演示实例：起一个装满中文假数据的 OpenDots，给改网页界面时看效果、截图对比用。
//
// 平台是真的（真数据库、真 HTTP、真 git），只有外面的边界是假的：Dot 和信息搜集的模型是 FauxDotModel、FauxInfoModel
// （回复全是 demo-ui/director.ts、demo-ui/seed.ts 里写好的），搜索来源是 FakeSearchSource，网页由本机的 FakeWebServer
// 提供，Agent 是 FakeCodex。灌的数据是一个"记账本"项目几小时里的故事：总 Dot「总管」和两个专业 Dot「仓库管家」「文档编辑」，
// 各种状态的任务单（已提交、处理中、等决定、已完成、失败、已取消）和计划、各种状态的 Agent（在跑、完成、失败、归档、
// 等审批、等派活批准）和时间线、信息搜集（完成、在跑、失败、等批准）、收件箱里的审批和提问、通知、设置里的假模型供应商。
//
// 用法（在仓库根目录；先 pnpm build:web 构建网页）：
//   node packages/testkit/e2e/demo-ui.ts
//       灌好数据后一直开着，打印一次性配对链接。在终端里输入 p 回车换一个新链接；Ctrl-C 退出并删掉临时目录。
//       端口用 OPENDOTS_DEMO_PORT（默认 7790；7787 留给别的预览服务，不用）。
//   node packages/testkit/e2e/demo-ui.ts --screenshot <输出目录> [--dark | --both]
//       灌好数据后用无头 Chrome（/usr/bin/google-chrome）逐页截 1440×900 的 PNG：默认浅色，--dark 只截深色，
//       --both 浅色、深色各一套（只灌一次数据）。文件名写明页面和配色，比如 dots-chief-light.png。截完关掉 Chrome 和平台，
//       退出码 0。截图时端口随便找一个空闲的（OPENDOTS_DEMO_PORT 给了就用它）。
//
// 安全：不调用任何模型、不联网（Chrome 的代理指到一个不通的本机端口，回环地址不走代理）、不读写 ~/.codex 和用户主目录：
// 数据目录、主密钥（scenarioMasterKeyFile）、项目仓库、平台看到的 HOME、Chrome 的用户目录都在 /tmp 下的临时目录里，退出时删掉。
// 检查命令要用真的 `codex sandbox`：演示里不配检查命令，codexBinary 指到一个不存在的路径，不会启动真的 codex。
// 演示时你在网页上批准、回答的东西照样生效，但 Agent 是假的，只会回一句、交一份简短的汇报；Dot 没有写好剧本的消息也只回一句。
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { ColorScheme } from "./demo-ui/chrome.ts";
import { startDemo, type Demo } from "./demo-ui/seed.ts";
import { captureShots } from "./demo-ui/shots.ts";

const RESERVED_PORT = 7787;
const DEFAULT_PORT = 7790;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error("用法：node packages/testkit/e2e/demo-ui.ts [--screenshot <输出目录> [--dark | --both]]");
  process.exit(2);
}

function parseArgs(argv: string[]): { shotDir: string | null; schemes: ColorScheme[] } {
  let shotDir: string | null = null;
  let dark = false;
  let both = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--screenshot") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) usage("--screenshot 后面要跟输出目录");
      shotDir = resolve(v);
    } else if (a === "--dark") dark = true;
    else if (a === "--both") both = true;
    else if (a === "--help" || a === "-h") usage();
    else usage(`不认识的参数：${a}`);
  }
  if ((dark || both) && !shotDir) usage("--dark、--both 只和 --screenshot 一起用");
  return { shotDir, schemes: both ? ["light", "dark"] : dark ? ["dark"] : ["light"] };
}

function portFromEnv(fallback: number): number {
  const raw = process.env.OPENDOTS_DEMO_PORT;
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) usage(`OPENDOTS_DEMO_PORT 不是有效的端口：${raw}`);
  if (n === RESERVED_PORT) usage(`端口 ${RESERVED_PORT} 留给别的预览服务，换一个（默认 ${DEFAULT_PORT}）`);
  return n;
}

const args = parseArgs(process.argv.slice(2));
const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
if (!existsSync(webDist)) usage(`还没有构建网页（${webDist} 不存在）：先运行 pnpm build:web。`);
const log = (line: string) => console.log(line);
const port = portFromEnv(args.shotDir ? 0 : DEFAULT_PORT);

log("正在起演示实例、灌数据（大约半分钟）…");
const t0 = Date.now();
let demo: Demo;
try {
  demo = await startDemo({ port, staticDir: webDist, log: (l) => log(`  ${l}`) });
} catch (e) {
  console.error(`灌数据失败：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  process.exit(1);
}
log(`数据灌好了（${((Date.now() - t0) / 1000).toFixed(1)} 秒），地址 ${demo.baseUrl}`);

if (args.shotDir) {
  let code = 0;
  try {
    const shots = await captureShots({ baseUrl: demo.baseUrl, pairingUrl: () => demo.pairingUrl(), ids: demo.ids, outDir: args.shotDir, schemes: args.schemes, log });
    log(`截了 ${shots.length} 张，放在 ${args.shotDir}`);
  } catch (e) {
    console.error(`截图失败：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    code = 1;
  } finally {
    await demo.close();
  }
  process.exit(code);
}

// ---------- 一直开着 ----------
demo.followRealTime();
const printLink = () => log(`\n配对链接（5 分钟内有效，只能用一次）：\n  ${demo.pairingUrl()}\n输入 p 回车换一个新链接，Ctrl-C 退出。\n`);
printLink();
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  log("\n正在关闭演示实例、删掉临时目录…");
  rl.close();
  await demo.close();
  process.exit(0);
};
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim().toLowerCase() === "p") printLink();
});
// stdin 关了（比如在后台跑、没有终端）不退出，等 Ctrl-C 或 SIGTERM。
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
