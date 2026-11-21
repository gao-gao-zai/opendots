// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 的真实模型验收（m4-spec 12.6 的 DeepSeek Harness 一项，acp 验证第 8 节的 13 个问题）：
// 内置的 dsh 条目经平台的 runtime.install 安装（npm 包 @deepseek-ai/dsh@0.2.2-rc.1，装进临时数据目录），模型接口经本机代理
// 用 DeepSeek 的密钥；你直接建 dsh 的 Agent（POST /agents，不经 Dot，Dot 用假的 Codex 驱动、不调模型）。
// 临时数据目录、临时 HOME、另一个端口（不碰 7787）。流程和检查见 m4-acceptance/run.ts，第 1～8 步：
//   1 安装、启用、检测（ready、版本、模型列表）  2 读写文件、跑命令、越权命令一准一拒、经 MCP 交汇报
//   3 AGENTS.md 里的标记进没进汇报  4 中断长 sleep，不留进程  5 重启平台后 session/resume，追问第一次写的文件
//   6 无效密钥：错误码、错误文本、条目标成 needs_auth  7 代理记的用量和花费  8 关闭、报告、删密钥、查密钥
//
// 只在你同意调用模型时手动运行，不在 pnpm test 里：
//   OPENDOTS_E2E_REAL_M4=1 node packages/testkit/e2e/real-m4-acceptance.ts
// 干跑（假 dsh、本机的假 DeepSeek，不联网、不装 npm 包、不读真的密钥文件）：
//   OPENDOTS_E2E_DRY=1 node packages/testkit/e2e/real-m4-acceptance.ts
//
// 环境变量：
//   OPENDOTS_E2E_DEEPSEEK_KEY_FILE   密钥文件，真跑必须设，没有默认位置（只读一次，读进来直接加密存进密钥库，不打印）
//   OPENDOTS_E2E_DSH_PREFIX          已有的 dsh 安装（npm --prefix 的目录，或者入口文件）：不经 runtime.install，直接改条目的启动命令
//                                    （第 1 步的"装好了"那两项就不查了）
//   OPENDOTS_E2E_M4_MODEL            dsh 的模型（检测出的显示名），默认挑 DeepSeek-V4.1-Flash，没有就挑名字里有 Flash 的
//   OPENDOTS_E2E_M4_REASONING        思考强度（检测出的值，比如 low、high），默认用 dsh 自己的默认
//   OPENDOTS_E2E_M4_MAX_COST_USD     总花费上限：每一步之前、等待时都查（按下面的单价估算），超过就中断 Agent、不跑后面的步骤，默认 0.8
//   OPENDOTS_E2E_TIMEOUT_MIN         整个流程的时间上限（分钟），默认 40
//   OPENDOTS_E2E_STEP_TIMEOUT_MIN    每一轮等 Agent 停下来的上限（分钟），默认 8
//   OPENDOTS_E2E_INSTALL_TIMEOUT_MIN 安装的上限（分钟），默认 15
//   OPENDOTS_E2E_M4_TMP              临时目录建在哪里，默认系统的临时目录（dsh 的沙箱会把 /tmp 换成空的 tmpfs，工作区目录另外绑进去）
//   OPENDOTS_E2E_M4_KEEP_DATA        设成 1 时跑完留着数据目录（有密钥库的密文；主密钥一律删，解不开）
//
// 单价（美元 / 百万 token，pi-ai 目录里 deepseek 的两个模型，见 run.ts 的 PRICES）：
//   flash：输入 0.3，输出 1.2，缓存读 0.006（缓存写按输入价算）；pro：输入 1.32，输出 3.96，缓存读 0.044。
// 预计 15～30 次模型请求（第 2 步的任务约 8～12 次，sleep、追问、无效密钥各几次；无效密钥的请求上游回 401，不计费），
// flash 下花费约 $0.03～0.15。最坏不超过上面的上限。dsh 会话的系统提示词较长，大部分输入应走缓存。
// 平台的环境只给 PATH、LANG、USER 和代理变量，HOME 指到临时目录。注意：平台的代理直接连 api.deepseek.com，
// 不经 https_proxy；这台机器连不上 DeepSeek 时第 2 步会失败（错误在平台日志和报告里）。
// 报告写在 <临时目录>/report.json（每项检查的期望和实际、acp 验证第 8 节的回答、花费），ACP 的协议记录（精简过、不含令牌）在
// acp-wire.jsonl。跑完删掉主密钥（keys/）、数据目录（data/，有密钥库的密文、dsh 的会话）和 home/，只留报告、日志、记录、测试项目，
// 路径打印出来；看完把整个临时目录删掉。
// 密钥不打印、不写进报告和日志：关闭平台后脚本自己查一遍报告、日志和数据目录（删之前），出现了就算验收失败。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickHostEnv } from "./m2-acceptance/run.ts";
import { runDryM4Acceptance } from "./m4-acceptance/dry.ts";
import { MISSING_KEY_FILE_MESSAGE, Scrubber, keyFileFromEnv, runM4Acceptance, type M4Result } from "./m4-acceptance/run.ts";

const env = process.env;
const dry = env.OPENDOTS_E2E_DRY === "1";
if (!dry && env.OPENDOTS_E2E_REAL_M4 !== "1") {
  console.error("这个脚本会安装 dsh、调用真实模型（DeepSeek）并产生费用。确认要跑时设置 OPENDOTS_E2E_REAL_M4=1；只想干跑设置 OPENDOTS_E2E_DRY=1。");
  process.exit(2);
}
// 真跑的密钥文件只认 OPENDOTS_E2E_DEEPSEEK_KEY_FILE（没有默认位置）：没设就在建临时目录之前停下。干跑不读它
const keyFile = dry ? "" : keyFileFromEnv(env);
if (keyFile === null) {
  console.error(MISSING_KEY_FILE_MESSAGE);
  process.exit(2);
}

function num(name: string, def: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`${name} 要是正数，现在是 ${raw}`);
    process.exit(2);
  }
  return n;
}

const base = env.OPENDOTS_E2E_M4_TMP || tmpdir();
mkdirSync(base, { recursive: true });
const root = realpathSync(mkdtempSync(join(base, dry ? "opendots-e2e-m4-dry-" : "opendots-e2e-m4-")));
const totalTimeoutMs = dry ? Math.min(num("OPENDOTS_E2E_TIMEOUT_MIN", 40) * 60_000, 300_000) : num("OPENDOTS_E2E_TIMEOUT_MIN", 40) * 60_000;
/** 总时间到了以后留给关闭平台、写报告、删密钥的时间；再不结束就强制退出。 */
const GRACE_MS = 5 * 60_000;

// 所有打印出去的文字都先去掉密钥原文：读到密钥后 run.ts 给它 setSecret，未捕获的异常、顶层的报错也过一遍
const scrubber = new Scrubber();
const say = (s: string) => console.error(scrubber.scrub("progress", s));

/** 来不及照常收尾时：同步删掉主密钥（数据目录里的密钥库密文没有它解不开），告诉你临时目录在哪，然后退出。 */
function hardExit(why: string, code: number): never {
  let removed = "已删掉主密钥";
  try {
    rmSync(join(root, "keys"), { recursive: true, force: true });
  } catch (e) {
    removed = `删主密钥失败（${(e as Error).message}），请手动删 ${join(root, "keys")}`;
  }
  say(`${why}：${removed}。没有照常收尾：报告可能没写，Agent 进程可能还在。临时目录（data/ 里有密钥库的密文，看完请整个删掉）：${root}`);
  process.exit(code);
}

// Ctrl-C：不直接退出，让等待提前结束，照常关闭平台、写报告；再按一次就删掉主密钥后强制退出。SIGTERM、SIGHUP 直接这样退出。
const ac = new AbortController();
process.once("SIGINT", () => {
  console.log("收到 Ctrl-C：停止等待，关闭平台并写报告（再按一次强制退出）");
  ac.abort(new Error("被 Ctrl-C 中断"));
  process.once("SIGINT", () => hardExit("又按了一次 Ctrl-C，强制退出", 130));
});
process.once("SIGTERM", () => hardExit("收到 SIGTERM，强制退出", 143));
process.once("SIGHUP", () => hardExit("收到 SIGHUP，强制退出", 129));
// 总时间只在等待里检查；平台启动、关闭之类卡住时由这个定时器兜底（unref：正常结束时不拖住进程）
setTimeout(() => hardExit(`超过总时间 ${Math.round(totalTimeoutMs / 60_000)} 分钟加 ${GRACE_MS / 60_000} 分钟宽限还没结束`, 1), totalTimeoutMs + GRACE_MS).unref();
process.on("uncaughtException", (e) => say(`未捕获的异常：${e.stack ?? String(e)}`));
process.on("unhandledRejection", (e) => say(`未处理的 Promise 拒绝：${(e as Error)?.stack ?? String(e)}`));

let result: M4Result;
try {
  if (dry) {
    if (env.OPENDOTS_E2E_DEEPSEEK_KEY_FILE) console.log("干跑不读 OPENDOTS_E2E_DEEPSEEK_KEY_FILE，用临时目录里的假密钥。");
    if (env.OPENDOTS_E2E_DSH_PREFIX) console.log("干跑不用 OPENDOTS_E2E_DSH_PREFIX，用假的 dsh。");
    result = await runDryM4Acceptance({ root, totalTimeoutMs, signal: ac.signal, scrubber });
  } else {
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    result = await runM4Acceptance({
      mode: "real",
      root,
      keyFile,
      // HOME 指到临时目录：平台和 dsh 不碰你的主目录
      hostEnv: { ...pickHostEnv(env), HOME: home },
      totalTimeoutMs,
      stepTimeoutMs: num("OPENDOTS_E2E_STEP_TIMEOUT_MIN", 8) * 60_000,
      installTimeoutMs: num("OPENDOTS_E2E_INSTALL_TIMEOUT_MIN", 15) * 60_000,
      maxCostUsd: num("OPENDOTS_E2E_M4_MAX_COST_USD", 0.8),
      model: env.OPENDOTS_E2E_M4_MODEL || null,
      reasoning: env.OPENDOTS_E2E_M4_REASONING || null,
      dshPrefix: env.OPENDOTS_E2E_DSH_PREFIX || null,
      keepData: env.OPENDOTS_E2E_M4_KEEP_DATA === "1",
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
