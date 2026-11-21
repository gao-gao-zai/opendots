// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 的端到端验收（m2-spec 第 10 节第 3 步）：Dot 和信息搜集用 DeepSeek 的模型（deepseek/deepseek-flash），
// 搜索用 DeepSeek 的 Search API，Agent 用本机已登录的 Codex（会调用模型、花钱）。流程见 m2-acceptance/run.ts。
//
// 只在你同意调用模型时手动运行，不在 pnpm test 里：
//   OPENDOTS_E2E_REAL_M2=1 node packages/testkit/e2e/real-m2-acceptance.ts
// 干跑（假模型、假 Codex、本机假搜索服务，不联网、不读真的密钥文件）：
//   OPENDOTS_E2E_DRY=1 node packages/testkit/e2e/real-m2-acceptance.ts
//
// 环境变量：
//   OPENDOTS_E2E_DEEPSEEK_KEY_FILE  密钥文件，真跑必须设，没有默认位置（只读一次，读进来直接加密存进密钥库）
//   OPENDOTS_E2E_TIMEOUT_MIN        整个流程的时间上限（分钟），默认 30
//   OPENDOTS_E2E_IDLE_MIN           平台这么久没有任何事件就不再等（分钟），默认 10
//   OPENDOTS_E2E_PATROL             设成 0 不做第二步（触发模型巡检的那张单）
//   OPENDOTS_E2E_PATROL_SLEEP_SEC   第二步让 Agent 等多少秒，默认 390（巡检间隔是 5 分钟，Agent 连续运行满 5 分钟后的
//                                   下一次看门狗检查才巡检；短于 360 秒会提醒）
//   OPENDOTS_E2E_PATROL_GRACE_MIN   巡检之后再等第二张单结束的时间（分钟），默认 3
//   OPENDOTS_E2E_MODEL              Dot 和信息搜集的模型（pi-ai 的 deepseek 供应商下的编号），默认 deepseek-flash
//   OPENDOTS_E2E_DEEPSEEK_SEARCH_URL  搜索接口地址，默认 https://api.deepseek.com
//
// 用本机已登录的 Codex（默认 CODEX_HOME），不改它的配置、不复制登录凭据；报告里列出这一次的 Codex 会话记录的路径（只列，不读）。
// 平台的环境只给 PATH、HOME、LANG、USER 和代理变量（http_proxy、https_proxy、no_proxy，大小写两种）。
// 数据目录和项目目录建在临时目录里，跑完不删，路径打印出来；报告写在 <临时目录>/report.json。
// 密钥不打印、不写进报告和日志：写完之后脚本自己再查一遍报告、日志和数据目录，出现了就算验收失败。
import { mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runDryAcceptance } from "./m2-acceptance/dry.ts";
import { DEFAULT_MODEL, LIMITS, MISSING_KEY_FILE_MESSAGE, Scrubber, keyFileFromEnv, pickHostEnv, runM2Acceptance, type AcceptanceResult } from "./m2-acceptance/run.ts";

const env = process.env;
const dry = env.OPENDOTS_E2E_DRY === "1";
if (!dry && env.OPENDOTS_E2E_REAL_M2 !== "1") {
  console.error("这个脚本会调用真实模型（DeepSeek、Codex）并产生费用。确认要跑时设置 OPENDOTS_E2E_REAL_M2=1；只想干跑设置 OPENDOTS_E2E_DRY=1。");
  process.exit(2);
}
// 真跑的密钥文件只认 OPENDOTS_E2E_DEEPSEEK_KEY_FILE（没有默认位置）：没设就在建临时目录之前停下。干跑不读它
const keyFile = dry ? "" : keyFileFromEnv(env);
if (keyFile === null) {
  console.error(MISSING_KEY_FILE_MESSAGE);
  process.exit(2);
}

function minutes(name: string, def: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def * 60_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`${name} 要是正数（分钟），现在是 ${raw}`);
    process.exit(2);
  }
  return n * 60_000;
}

function seconds(name: string, def: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`${name} 要是正整数（秒），现在是 ${raw}`);
    process.exit(2);
  }
  return n;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), dry ? "opendots-e2e-m2-dry-" : "opendots-e2e-m2-")));
const totalTimeoutMs = minutes("OPENDOTS_E2E_TIMEOUT_MIN", 30);
const patrolEnabled = env.OPENDOTS_E2E_PATROL !== "0";
const patrolSleepSec = seconds("OPENDOTS_E2E_PATROL_SLEEP_SEC", 390);
// 巡检在 Agent 连续运行满间隔之后的下一次看门狗检查（每 30 秒）才到点；sleep 短于间隔加 1 分钟时多半等不到巡检
if (!dry && patrolEnabled && patrolSleepSec < LIMITS.patrolIntervalMin * 60 + 60) {
  console.log(`提醒：OPENDOTS_E2E_PATROL_SLEEP_SEC=${patrolSleepSec} 秒，短于巡检间隔 ${LIMITS.patrolIntervalMin} 分钟加 1 分钟，多半触发不了巡检。`);
}

// 所有打印出去的文字都先去掉密钥原文：读到密钥后 run.ts 给它 setSecret，未捕获的异常、顶层的报错也过一遍
const scrubber = new Scrubber();
const say = (s: string) => console.error(scrubber.scrub("progress", s));

// Ctrl-C：不直接退出，让等待提前结束，照常关闭平台、写报告；再按一次强制退出。
const ac = new AbortController();
process.once("SIGINT", () => {
  console.log("收到 Ctrl-C：停止等待，关闭平台并写报告（再按一次强制退出）");
  ac.abort(new Error("被 Ctrl-C 中断"));
  process.once("SIGINT", () => process.exit(130));
});
process.on("uncaughtException", (e) => say(`未捕获的异常：${e.stack ?? String(e)}`));
process.on("unhandledRejection", (e) => say(`未处理的 Promise 拒绝：${(e as Error)?.stack ?? String(e)}`));

let result: AcceptanceResult;
try {
  if (dry) {
    if (env.OPENDOTS_E2E_DEEPSEEK_KEY_FILE) console.log("干跑不读 OPENDOTS_E2E_DEEPSEEK_KEY_FILE，用临时目录里的假密钥。");
    result = await runDryAcceptance({ root, patrol: patrolEnabled, totalTimeoutMs, signal: ac.signal, scrubber });
  } else {
    result = await runM2Acceptance({
      mode: "real",
      root,
      keyFile,
      model: { provider: DEFAULT_MODEL.provider, modelId: env.OPENDOTS_E2E_MODEL || DEFAULT_MODEL.modelId },
      searchBaseUrl: env.OPENDOTS_E2E_DEEPSEEK_SEARCH_URL || null,
      hostEnv: pickHostEnv(env),
      totalTimeoutMs,
      idleTimeoutMs: minutes("OPENDOTS_E2E_IDLE_MIN", 10),
      patrol: { enabled: patrolEnabled, sleepSec: patrolSleepSec, graceMs: minutes("OPENDOTS_E2E_PATROL_GRACE_MIN", 3) },
      codexHome: env.CODEX_HOME || join(homedir(), ".codex"),
      signal: ac.signal,
      scrubber,
    });
  }
} catch (e) {
  // 正常情况下 run.ts 自己兜住所有错误、写好报告；到这里说明连报告都没写成
  say(`验收脚本出错，报告可能没写成：${(e as Error)?.stack ?? String(e)}\n临时目录（没有删）：${root}`);
  process.exit(1);
}
process.exit(result.ok ? 0 : 1);
