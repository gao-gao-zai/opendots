// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 的真实验收：花费、搬数据目录、密钥库、外部程序令牌（m5-spec 12.5 的三项，17.4 的 V46、V48）。
// 真的 OpenDots（进程内的 createOpenDots），临时数据目录、临时 HOME、临时配置目录（XDG_CONFIG_HOME），另一个端口（不碰 7787）。
// 流程和检查见 m5-acceptance/spend-run.ts，第 1～5 步：
//   1 花费（V46）：dsh 的 Agent 经平台的模型接口代理用 DeepSeek 做一小轮；spend 落库、来源 proxy_estimate、
//     代理读到的 message.model 对上目录里的单价、GET /costs 算进去
//   2 密钥库（不调模型）：网页上切到口令模式（默认 Argon2：64 MiB、3 遍、并行 4），记耗时；重启、锁着、错口令、解锁
//   3 搬数据目录（真的 git）：网页上检查、开始搬，在新目录重启；查路径改写、worktree、旧副本；dsh 接着做一小步
//     （接续说明存进 continuation-notice.txt）；搬家前开的 Codex 线程（只 thread/start）带新 cwd 恢复（thread/resume）
//   4 外部程序令牌（V48）：网页上建令牌、照令牌页和 pair 打印的命令配对；codex 只用 -c 配 MCP，codex mcp list，
//     一次 codex exec（只读沙箱、临时目录）列工具、读概况、给测试 Dot（假模型）发一句；claude 只看连接（不调模型）
//   5 关闭、报告、删主密钥，查报告、日志、数据目录里没有 DeepSeek 密钥、口令、令牌原文、像 JWT 的字符串
//
// 只在你同意调用模型时手动运行，不在 pnpm test 里（DeepSeek 按量计费；codex exec 用你的 ChatGPT 订阅额度）：
//   OPENDOTS_E2E_REAL_M5_SPEND=1 node packages/testkit/e2e/real-m5-spend.ts
// 干跑（假 dsh、本机的假 DeepSeek 和假 Responses，不联网、不读真的密钥文件、不碰你的 ~/.codex、~/.claude、~/.config）：
//   OPENDOTS_E2E_DRY=1 node packages/testkit/e2e/real-m5-spend.ts
// 干跑会用 `unshare -rn` 把自己放进只有 lo 的网络命名空间再跑（这样才能跑真的 codex、claude 程序，模型请求只能到本机的假服务）；
// 建不了命名空间或者设了 OPENDOTS_E2E_M5_NO_NETNS=1 时不进命名空间，codex、claude 那几项记为没跑。
//
// 环境变量（真跑）：
//   OPENDOTS_E2E_DEEPSEEK_KEY_FILE  密钥文件，真跑必须设，没有默认位置（只读一次，读进来直接加密存进密钥库）
//   OPENDOTS_E2E_DSH_PREFIX         已有的 dsh 安装（npm --prefix 的目录，或者入口文件），默认 /tmp/opendots-acp-spike/dsh
//   OPENDOTS_E2E_M5_MODEL           dsh 的模型（检测出的显示名），默认挑名字里有 Flash 的
//   OPENDOTS_E2E_M5_REASONING       dsh 的思考强度，默认用 dsh 自己的默认
//   OPENDOTS_E2E_M5_MAX_COST_USD    DeepSeek 的花费上限（每一步之前、等待时都查，超过就中断 Agent、不跑后面的步骤），默认 0.5
//   OPENDOTS_E2E_TIMEOUT_MIN        整个流程的时间上限（分钟），默认 30
//   OPENDOTS_E2E_STEP_TIMEOUT_MIN   每一轮等 Agent 停下来的上限（分钟），真跑默认 6，干跑默认 1
//   OPENDOTS_E2E_CODEX_BIN          codex 程序，默认 PATH 里的 codex
//   OPENDOTS_E2E_CODEX_HOME         CODEX_HOME（ChatGPT 的登录在这里），默认 ~/.codex。脚本绝不打开 auth.json；
//                                   跑前跑后各算一次 config.toml 的哈希，改了就在报告里列出新增的行；记下 sessions/ 下新的文件
//   OPENDOTS_E2E_M5_CODEX_MODEL     codex exec 的模型（-m），默认用 codex 自己的默认
//   OPENDOTS_E2E_M5_CODEX_EFFORT    codex exec 的思考强度（-c model_reasoning_effort），默认 low；设成空串用 codex 的默认
//   OPENDOTS_E2E_M5_NO_CODEX        设成 1 时不跑 Codex 的几项（线程恢复、mcp list、exec）
//   OPENDOTS_E2E_M5_CODEX_THREAD_TURN 设成 1 时搬家前开的 Codex 线程先做一小轮（多调一次模型，ChatGPT 额度）。不设时只 thread/start，
//                                   没有 turn 的线程 Codex 不写 rollout，搬家后的 thread/resume 记为没跑
//   OPENDOTS_E2E_CLAUDE_BIN         SDK 带的 claude 程序（只做 mcp add / list / get，不调模型），
//                                   默认 /tmp/m5chk-claude-sdk 里的那个（存在时）；没有就记为没跑
//   OPENDOTS_E2E_M5_TMP             临时目录建在哪里，默认系统的临时目录
//   OPENDOTS_E2E_M5_KEEP_DATA       设成 1 时跑完留着数据目录（有密钥库的密文；主密钥一律删，解不开）
//
// 预计的模型调用（真跑）：
//   DeepSeek（dsh，flash）：两小轮，每轮 2～5 次请求（读 README、交汇报），共 4～10 次；dsh 的系统提示词长，大部分输入走缓存，
//     花费约 $0.005～0.03。上限 $0.5，整个脚本远低于 $1。
//   codex exec：一次，3～4 次模型请求（概况、发话、收尾），走 ChatGPT 订阅额度，不按量计费；codex mcp list 和线程的
//     thread/start、thread/resume 都不调模型。claude 不调模型。
//   用时约 3～8 分钟（Argon2 默认参数的切换和解锁各 1～3 秒；搬家几秒；codex exec 1～3 分钟）。
// 平台的环境只给 PATH、LANG、USER 和代理变量，HOME 指到临时目录。平台的模型接口代理直接连 api.deepseek.com，不经 https_proxy。
// 报告写在 <临时目录>/report.json（每项检查的期望和实际、耗时、花费、CODEX_HOME 的变化），搬家后的接续说明原文在
// continuation-notice.txt，ACP 的协议记录（精简过）在 acp-wire.jsonl。跑完删掉 keys/（主密钥、指针、搬家记录、令牌文件）、
// 数据目录和各个临时 HOME，只留报告、日志、记录、测试项目；看完把整个临时目录删掉。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { codexBaseEnv } from "@opendots/server";
import { MISSING_KEY_FILE_MESSAGE, keyFileFromEnv, pickHostEnv } from "./m2-acceptance/run.ts";
import { runDryM5Spend } from "./m5-acceptance/spend-dry.ts";
import { SecretScrubber } from "./m5-acceptance/spend-checks.ts";
import { runM5Spend, type ClaudeSetup, type CodexSetup, type M5SpendResult } from "./m5-acceptance/spend-run.ts";
import { assertOffline } from "./m5-checks/codex/app-server.ts";

const env = process.env;
const dry = env.OPENDOTS_E2E_DRY === "1";
if (!dry && env.OPENDOTS_E2E_REAL_M5_SPEND !== "1") {
  console.error(
    "这个脚本会调用真实模型：DeepSeek（按量计费，上限 $0.5）和一次 codex exec（你的 ChatGPT 订阅额度）。确认要跑时设置 OPENDOTS_E2E_REAL_M5_SPEND=1；只想干跑设置 OPENDOTS_E2E_DRY=1。",
  );
  process.exit(2);
}
// 真跑的密钥文件只认 OPENDOTS_E2E_DEEPSEEK_KEY_FILE（没有默认位置）：没设就在建临时目录之前停下。干跑不读它
const keyFile = dry ? "" : keyFileFromEnv(env);
if (keyFile === null) {
  console.error(MISSING_KEY_FILE_MESSAGE);
  process.exit(2);
}
const SDK_CLAUDE = "/tmp/m5chk-claude-sdk/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude";
const DEFAULT_DSH_PREFIX = "/tmp/opendots-acp-spike/dsh";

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

// ---------- 干跑：先把自己放进只有 lo 的网络命名空间 ----------
const inNetns = env.OPENDOTS_E2E_M5_IN_NETNS === "1";
if (dry && !inNetns && env.OPENDOTS_E2E_M5_NO_NETNS !== "1" && process.platform === "linux") {
  const probe = spawnSync("unshare", ["-rn", "sh", "-c", "ip link set lo up"], { stdio: "ignore", timeout: 10_000 });
  if (probe.status === 0) {
    const base = env.OPENDOTS_E2E_M5_TMP || tmpdir();
    mkdirSync(base, { recursive: true });
    const root = realpathSync(mkdtempSync(join(base, "opendots-e2e-m5-spend-dry-")));
    const runnerHome = join(root, "runner-home");
    mkdirSync(runnerHome, { recursive: true, mode: 0o700 });
    // 命名空间里的环境从零拼：HOME 指到临时目录（不碰你的主目录），只传干跑用得到的几个变量
    const childEnv: Record<string, string> = {
      PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      HOME: runnerHome,
      TMPDIR: env.OPENDOTS_E2E_M5_TMP || tmpdir(),
      OPENDOTS_E2E_DRY: "1",
      OPENDOTS_E2E_M5_IN_NETNS: "1",
      OPENDOTS_E2E_M5_ROOT: root,
    };
    for (const k of ["OPENDOTS_E2E_TIMEOUT_MIN", "OPENDOTS_E2E_STEP_TIMEOUT_MIN", "OPENDOTS_E2E_CODEX_BIN", "OPENDOTS_E2E_CLAUDE_BIN", "OPENDOTS_E2E_M5_NO_CODEX"]) if (env[k] !== undefined) childEnv[k] = env[k]!;
    const self = fileURLToPath(import.meta.url);
    const child = spawn("unshare", ["-rn", "sh", "-c", 'ip link set lo up && exec "$@"', "sh", process.execPath, ...process.execArgv, self], { stdio: "inherit", env: childEnv });
    // Ctrl-C 同一个进程组都收到，由里面的脚本处理；SIGTERM、SIGHUP 转给它
    process.on("SIGINT", () => {});
    for (const s of ["SIGTERM", "SIGHUP"] as const) process.on(s, () => child.kill(s));
    child.on("close", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
    await new Promise(() => {});
  }
  console.log("建不了没有网络的命名空间（unshare -rn）：不进命名空间干跑，codex、claude 那几项记为没跑。");
}
if (dry && inNetns) assertOffline();

const base = env.OPENDOTS_E2E_M5_TMP || tmpdir();
mkdirSync(base, { recursive: true });
const root = env.OPENDOTS_E2E_M5_ROOT && inNetns ? realpathSync(env.OPENDOTS_E2E_M5_ROOT) : realpathSync(mkdtempSync(join(base, dry ? "opendots-e2e-m5-spend-dry-" : "opendots-e2e-m5-spend-")));
const totalTimeoutMs = dry ? Math.min(num("OPENDOTS_E2E_TIMEOUT_MIN", 10) * 60_000, 600_000) : num("OPENDOTS_E2E_TIMEOUT_MIN", 30) * 60_000;
/** 总时间到了以后留给关闭平台、写报告、删密钥的时间；再不结束就强制退出。 */
const GRACE_MS = 5 * 60_000;

// 所有打印出去的文字都先去掉秘密（密钥、口令、令牌读到后 spend-run.ts 记进来）；未捕获的异常、顶层的报错也过一遍
const scrubber = new SecretScrubber();
const say = (s: string) => console.error(scrubber.scrub("progress", s));

/** 来不及照常收尾时：同步删掉 keys/（主密钥、指针、令牌文件；数据目录里的密钥库密文没有主密钥解不开），然后退出。 */
function hardExit(why: string, code: number): never {
  let removed = "已删掉主密钥和令牌文件（keys/）";
  try {
    rmSync(join(root, "keys"), { recursive: true, force: true });
  } catch (e) {
    removed = `删 keys/ 失败（${(e as Error).message}），请手动删 ${join(root, "keys")}`;
  }
  say(`${why}：${removed}。没有照常收尾：报告可能没写，Agent、codex 进程可能还在。临时目录（看完请整个删掉）：${root}`);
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
setTimeout(() => hardExit(`超过总时间 ${Math.round(totalTimeoutMs / 60_000)} 分钟加 ${GRACE_MS / 60_000} 分钟宽限还没结束`, 1), totalTimeoutMs + GRACE_MS).unref();
process.on("uncaughtException", (e) => say(`未捕获的异常：${e.stack ?? String(e)}`));
process.on("unhandledRejection", (e) => say(`未处理的 Promise 拒绝：${(e as Error)?.stack ?? String(e)}`));

const claudeBin = env.OPENDOTS_E2E_CLAUDE_BIN || (existsSync(SDK_CLAUDE) ? SDK_CLAUDE : null);
const noCodex = env.OPENDOTS_E2E_M5_NO_CODEX === "1";

let result: M5SpendResult;
try {
  if (dry) {
    if (env.OPENDOTS_E2E_DEEPSEEK_KEY_FILE) console.log("干跑不读 OPENDOTS_E2E_DEEPSEEK_KEY_FILE，用临时目录里的假密钥。");
    if (env.OPENDOTS_E2E_CODEX_HOME) console.log("干跑不用 OPENDOTS_E2E_CODEX_HOME，用临时的 CODEX_HOME。");
    result = await runDryM5Spend({
      root,
      totalTimeoutMs,
      stepTimeoutMs: num("OPENDOTS_E2E_STEP_TIMEOUT_MIN", 1) * 60_000,
      offline: inNetns && !noCodex,
      codexBin: env.OPENDOTS_E2E_CODEX_BIN || null,
      claudeBin,
      signal: ac.signal,
      scrubber,
    });
  } else {
    const home = join(root, "home");
    const tmp = join(root, "tmp");
    for (const d of [home, tmp]) mkdirSync(d, { recursive: true, mode: 0o700 });
    // HOME 指到临时目录：平台、dsh、codex 都不碰你的主目录（codex 的登录从 CODEX_HOME 读）
    const hostEnv: Record<string, string> = { ...pickHostEnv(env), HOME: home };
    let codex: CodexSetup | { skip: string };
    if (noCodex) codex = { skip: "设了 OPENDOTS_E2E_M5_NO_CODEX=1" };
    else {
      const bin = env.OPENDOTS_E2E_CODEX_BIN || "codex";
      const codexHome = env.OPENDOTS_E2E_CODEX_HOME || join(homedir(), ".codex");
      const v = spawnSync(bin, ["--version"], { env: { PATH: hostEnv.PATH ?? "/usr/bin:/bin", HOME: home, CODEX_HOME: join(root, "no-such-codex-home") }, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
      if (v.status !== 0) codex = { skip: `codex 程序跑不起来（${bin} --version 退出码 ${v.status}）` };
      else if (!existsSync(codexHome)) codex = { skip: `CODEX_HOME ${codexHome} 不存在（没登录 ChatGPT）` };
      else {
        const effort = env.OPENDOTS_E2E_M5_CODEX_EFFORT ?? "low";
        codex = {
          bin,
          codexHome,
          // codex exec、mcp list 的环境：代理变量照传（ChatGPT 要联网），HOME 是临时目录，登录在 CODEX_HOME
          cliEnv: { ...hostEnv, CODEX_HOME: codexHome, TMPDIR: tmp, LANG: hostEnv.LANG ?? "C.UTF-8" },
          threadBaseEnv: codexBaseEnv(hostEnv, process.platform),
          // 不读你的 config.toml（模型、MCP、别的设置都不受它影响）；登录照样从 CODEX_HOME 读
          execArgs: ["--ignore-user-config", ...(env.OPENDOTS_E2E_M5_CODEX_MODEL ? ["-m", env.OPENDOTS_E2E_M5_CODEX_MODEL] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : [])],
          threadTurn: env.OPENDOTS_E2E_M5_CODEX_THREAD_TURN === "1",
          execTimeoutMs: 6 * 60_000,
          real: true,
        };
      }
    }
    const claude: ClaudeSetup | { skip: string } =
      claudeBin && existsSync(claudeBin) ? { bin: claudeBin, timeoutMs: 60_000 } : { skip: `没有 claude 程序（OPENDOTS_E2E_CLAUDE_BIN 没设，默认的 ${SDK_CLAUDE} 也不存在）` };
    result = await runM5Spend({
      mode: "real",
      root,
      keyFile,
      hostEnv,
      totalTimeoutMs,
      stepTimeoutMs: num("OPENDOTS_E2E_STEP_TIMEOUT_MIN", 6) * 60_000,
      maxCostUsd: num("OPENDOTS_E2E_M5_MAX_COST_USD", 0.5),
      dshPrefix: env.OPENDOTS_E2E_DSH_PREFIX || DEFAULT_DSH_PREFIX,
      model: env.OPENDOTS_E2E_M5_MODEL || null,
      reasoning: env.OPENDOTS_E2E_M5_REASONING || null,
      codex,
      claude,
      keepData: env.OPENDOTS_E2E_M5_KEEP_DATA === "1",
      signal: ac.signal,
      scrubber,
    });
  }
} catch (e) {
  // 正常情况下 spend-run.ts 自己兜住所有错误、写好报告；到这里说明连报告都没写成
  hardExit(`验收脚本出错，报告可能没写成：${(e as Error)?.stack ?? String(e)}`, 1);
}
process.exit(result.ok ? 0 : 1);
