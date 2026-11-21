// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 的真实模型验收（m3-spec 12.1 第 1～8 步）：总 Dot 和专业 Dot 用 DeepSeek 的模型（deepseek/deepseek-flash），
// 临时数据目录、另一个端口（不碰 7787），网页上的操作走平台自己的 HTTP 接口。不用 Agent（假的 Codex 驱动，不执行 codex）。
// 流程和检查见 m3-acceptance/run.ts。
//
// 只在你同意调用模型时手动运行，不在 pnpm test 里：
//   OPENDOTS_E2E_REAL_M3=1 node packages/testkit/e2e/real-m3-acceptance.ts
// 干跑（假模型，不联网、不读真的密钥文件）：
//   OPENDOTS_E2E_DRY=1 node packages/testkit/e2e/real-m3-acceptance.ts
//
// 环境变量：
//   OPENDOTS_E2E_DEEPSEEK_KEY_FILE    密钥文件，真跑必须设，没有默认位置（只读一次，读进来直接加密存进密钥库）
//   OPENDOTS_E2E_MODEL                Dot 的模型（pi-ai 的 deepseek 供应商下的编号），默认 deepseek-flash
//   OPENDOTS_E2E_TIMEOUT_MIN          整个流程的时间上限（分钟），默认 45
//   OPENDOTS_E2E_STEP_TIMEOUT_MIN     每发一条消息后等平台停下来的上限（分钟），默认 8
//   OPENDOTS_E2E_M3_DAILY_COST_USD    每个 Dot 的日花费上限（runaway.dailyCostUsd），默认 0.5
//   OPENDOTS_E2E_M3_MAX_COST_USD      脚本自己的总花费上限：每一步、每条消息之前查，到了就停，默认 0.8
//   OPENDOTS_E2E_M3_TRIGGER_TOKENS    触发点（usage.warnAbsoluteTokens）；不给按专业 Dot 的系统提示词自动选（约 2 万）。
//                                     m3-spec 写的 8000 比系统提示词加工具集的估算（约 1 万）还小，压缩后的新会话一开始就超过，
//                                     压缩一定失败，所以默认不用它
//   OPENDOTS_E2E_M3_SMALL_WINDOW      第 7 步的 contextWindow 覆盖值；不给自动选（至少 6 万：要放得下 reserveTokens 16384 和摘要提示词）
//   OPENDOTS_E2E_M3_MAX_READS         第 3、4 步最多让 Dot 读几次背景资料，默认 8
//   OPENDOTS_E2E_M3_REASONING         专业 Dot 的思考级别（ModelRef.reasoning），默认 high；off 关掉（m3-spec 第 12 节第 8 项就测不到）
//   OPENDOTS_E2E_M3_SYSTEM_ROLE_MODEL 第 4 步专业 Dot 换成的模型，默认 deepseek-v4-pro（存记忆那条通知走 system 角色，第 12 节第 9 项）；
//                                     none 不换（第 9 项只测到 user 角色）
//   OPENDOTS_E2E_M3_KEEP_DATA         设成 1 时跑完留着数据目录（里面有密钥库的密文；主密钥一律删，解不开）
//
// 预计 45～65 次模型请求，花费约 $0.15～0.35：专业 Dot 开着思考（输出多一些），第 4 步约 8～14 次请求用 deepseek-v4-pro
// （单价是 deepseek-flash 的 3～4 倍，换过去的第一次请求没有缓存）。最坏不超过上面的总花费上限。
// 平台的环境只给 PATH、LANG、USER 和代理变量，HOME 指到临时目录。
// 报告写在 <临时目录>/report.json（每一步的花费、命中率、脱敏后的摘要原文、第 12 节第 7～9 项）。跑完删掉主密钥（keys/）、
// 数据目录（data/，有密钥库的密文）和 home/，只留报告、平台日志、进度，路径打印出来；摘要抄进实现笔记后把整个临时目录删掉。
// 密钥不打印、不写进报告和日志：关闭平台后脚本自己查一遍报告、日志和数据目录（删之前），出现了就算验收失败。
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickHostEnv } from "./m2-acceptance/run.ts";
import { runDryM3Acceptance } from "./m3-acceptance/dry.ts";
import { DEFAULT_MODEL, DEFAULT_REASONING, DEFAULT_SYSTEM_ROLE_MODEL, MISSING_KEY_FILE_MESSAGE, Scrubber, keyFileFromEnv, runM3Acceptance, type M3Result } from "./m3-acceptance/run.ts";

const env = process.env;
const dry = env.OPENDOTS_E2E_DRY === "1";
if (!dry && env.OPENDOTS_E2E_REAL_M3 !== "1") {
  console.error("这个脚本会调用真实模型（DeepSeek）并产生费用。确认要跑时设置 OPENDOTS_E2E_REAL_M3=1；只想干跑设置 OPENDOTS_E2E_DRY=1。");
  process.exit(2);
}
// 真跑的密钥文件只认 OPENDOTS_E2E_DEEPSEEK_KEY_FILE（没有默认位置）：没设就在建临时目录之前停下。干跑不读它
const keyFile = dry ? "" : keyFileFromEnv(env);
if (keyFile === null) {
  console.error(MISSING_KEY_FILE_MESSAGE);
  process.exit(2);
}

function num(name: string, def: number, opts: { int?: boolean } = {}): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || (opts.int && !Number.isInteger(n))) {
    console.error(`${name} 要是正${opts.int ? "整" : ""}数，现在是 ${raw}`);
    process.exit(2);
  }
  return n;
}
const optionalInt = (name: string): number | null => (env[name] ? num(name, 1, { int: true }) : null);
// 思考级别只认 pi-ai 的几种（deepseek-flash 认 low、high、max，deepseek-v4-pro 认 high、max）；写错了平台会悄悄当成不思考
const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
if (env.OPENDOTS_E2E_M3_REASONING && !REASONING_LEVELS.includes(env.OPENDOTS_E2E_M3_REASONING)) {
  console.error(`OPENDOTS_E2E_M3_REASONING 要是 ${REASONING_LEVELS.join("、")} 之一，现在是 ${env.OPENDOTS_E2E_M3_REASONING}`);
  process.exit(2);
}

const root = realpathSync(mkdtempSync(join(tmpdir(), dry ? "opendots-e2e-m3-dry-" : "opendots-e2e-m3-")));
const totalTimeoutMs = num("OPENDOTS_E2E_TIMEOUT_MIN", 45) * 60_000;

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

let result: M3Result;
try {
  if (dry) {
    if (env.OPENDOTS_E2E_DEEPSEEK_KEY_FILE) console.log("干跑不读 OPENDOTS_E2E_DEEPSEEK_KEY_FILE，用临时目录里的假密钥。");
    result = await runDryM3Acceptance({ root, totalTimeoutMs, signal: ac.signal, scrubber });
  } else {
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    result = await runM3Acceptance({
      mode: "real",
      root,
      keyFile,
      model: { provider: DEFAULT_MODEL.provider, modelId: env.OPENDOTS_E2E_MODEL || DEFAULT_MODEL.modelId },
      // HOME 指到临时目录：平台不碰你的主目录
      hostEnv: { ...pickHostEnv(env), HOME: home },
      totalTimeoutMs,
      stepTimeoutMs: num("OPENDOTS_E2E_STEP_TIMEOUT_MIN", 8) * 60_000,
      triggerTokens: optionalInt("OPENDOTS_E2E_M3_TRIGGER_TOKENS"),
      smallWindow: optionalInt("OPENDOTS_E2E_M3_SMALL_WINDOW"),
      dailyCostUsd: num("OPENDOTS_E2E_M3_DAILY_COST_USD", 0.5),
      maxCostUsd: num("OPENDOTS_E2E_M3_MAX_COST_USD", 0.8),
      maxReadTurns: num("OPENDOTS_E2E_M3_MAX_READS", 8, { int: true }),
      reasoning: env.OPENDOTS_E2E_M3_REASONING === "off" ? null : env.OPENDOTS_E2E_M3_REASONING || DEFAULT_REASONING,
      systemRoleModelId: env.OPENDOTS_E2E_M3_SYSTEM_ROLE_MODEL === "none" ? null : env.OPENDOTS_E2E_M3_SYSTEM_ROLE_MODEL || DEFAULT_SYSTEM_ROLE_MODEL,
      keepData: env.OPENDOTS_E2E_M3_KEEP_DATA === "1",
      signal: ac.signal,
      scrubber,
    });
  }
} catch (e) {
  // 正常情况下 run.ts 自己兜住所有错误、写好报告；到这里说明连报告都没写成
  say(`验收脚本出错，报告可能没写成：${(e as Error)?.stack ?? String(e)}\n临时目录（没有删，里面可能有主密钥 keys/ 和数据目录 data/，看完请整个删掉）：${root}`);
  process.exit(1);
}
process.exit(result.ok ? 0 : 1);
