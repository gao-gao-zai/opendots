// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 的真实模型验收：Codex 大脑（m5-spec 12.5 "Codex 大脑"第 1～9 项，加上 17.4 的 V44 观察）。
// 用你本机登录的 Codex（ChatGPT 订阅，花订阅额度，不花钱）跑一个总管 Dot 和一个专员 Dot，专员派一个只读的 Codex Agent。
// 临时数据目录、临时 HOME、另一个端口（不碰 7787）；Dot 和 Agent 的 app-server 用你的 CODEX_HOME（默认 ~/.codex）。
// 流程和检查见 m5-acceptance/codex-dot-run.ts：
//   1 总管只经 MCP 工具做事（V44：自带工具、命名空间、unseen_tool、account/read 的样子、额度错误的样子）
//   2 派只读 Codex Agent、收到汇报   3 插话（Dot 在跑、MCP 工具在跑）   8 两次唤醒之间的缓存命中
//   4 手动压缩（存记忆、远程压缩、补发后知道手上的任务单、tokensAfter 和估算）   5 第一层兜底（改小窗口，Codex 一轮中途自己压缩）
//   6 第二层兜底（换模型走接替，摘要给人看）   7 重启：空闲、一轮中途、线程找不到（短命 app-server 的一次性摘要，m5-spec 2.12、3.9）
//   9 花费标走订阅额度、额度百分比
//
// 只在你同意调用模型时手动运行，不在 pnpm test 里：
//   OPENDOTS_E2E_REAL_M5_CODEX=1 node packages/testkit/e2e/real-m5-codex-dot.ts
// 干跑（真的 codex 0.169.0 对着本机的假 Responses 服务，在没有网络的命名空间里、临时 HOME 和临时 CODEX_HOME 下跑，不调模型、
// 不碰你的 ~/.codex、~/.claude、~/.config 和主目录）：
//   OPENDOTS_E2E_DRY=1 node packages/testkit/e2e/real-m5-codex-dot.ts
//
// 环境变量：
//   OPENDOTS_E2E_CODEX_HOME            真跑用的 CODEX_HOME，默认 ~/.codex（只读 config.toml 算哈希、列 sessions 下的文件名；auth.json 只看在不在）
//   OPENDOTS_E2E_CODEX_BIN             codex 可执行文件（绝对路径），默认在 PATH 里找
//   OPENDOTS_E2E_M5_CODEX_MODEL        Dot 的模型，默认取 Codex 条目检测出的模型列表的第一个
//   OPENDOTS_E2E_M5_CODEX_MODEL2       第 6 项换成的模型，默认列表里另一个（优先名字里有 mini 的）
//   OPENDOTS_E2E_M5_CODEX_EFFORT       思考强度（low、medium、high），默认用 Codex 的默认
//   OPENDOTS_E2E_M5_CODEX_RESUME_FAIL  设成 0 时不跑第 7 项第三段（线程找不到）
//   OPENDOTS_E2E_M5_MAX_DOT_TURNS      两个 Dot 加起来最多跑几轮，到了就暂停 Dot、不跑后面的步骤，默认 60（干跑 120）
//   OPENDOTS_E2E_TIMEOUT_MIN           整个流程的时间上限（分钟），默认 75（干跑最多 20）
//   OPENDOTS_E2E_STEP_TIMEOUT_MIN      每一步等 Dot 停下来的上限（分钟），默认 8（干跑 2）
//   OPENDOTS_E2E_M5_TMP                临时目录建在哪里，默认系统的临时目录（干跑固定在 /tmp 下）
//   OPENDOTS_E2E_M5_KEEP_DATA          设成 1 时跑完留着数据目录（主密钥一律删）
//
// 预计（真跑）：Dot 约 25～35 轮、模型请求约 60～100 次（Agent 另有 2～4 次），30～50 分钟，全走订阅额度。
// 安全：不读、不复制、不打印 auth.json；不改 config.toml（开始前和关闭后各算一次哈希，变了把新增的行写进报告，
// Codex 以前会往里加 [projects."<路径>"] trust_level）；记下运行期间 <CODEX_HOME>/sessions 下新建的文件（只记路径）；
// 不开 codex 的 RUST_LOG；协议记录只记形状，跑完在报告、日志、记录里找像 JWT 的串（eyJ…），找到了算验收失败。
// 报告在 <临时目录>/report.json，codex 的协议记录（精简、去掉令牌）在 codex-wire.jsonl。
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pickHostEnv } from "./m2-acceptance/run.ts";
import { assertOffline } from "./m5-checks/codex/app-server.ts";
import { authFilePresent } from "./m5-acceptance/codex-dot-guard.ts";
import { DryBrain, writeDryCodexHome, type DryBrainIds } from "./m5-acceptance/codex-dot-dry.ts";
import { runM5CodexDot, type CodexDotResult } from "./m5-acceptance/codex-dot-run.ts";
import type { CodexDotMarkers } from "./m5-acceptance/codex-dot-text.ts";

const env = process.env;
const dry = env.OPENDOTS_E2E_DRY === "1";
if (!dry && env.OPENDOTS_E2E_REAL_M5_CODEX !== "1") {
  console.error("这个脚本会用你登录的 Codex 调用真实模型（花 ChatGPT 订阅额度）。确认要跑时设置 OPENDOTS_E2E_REAL_M5_CODEX=1；只想干跑设置 OPENDOTS_E2E_DRY=1。");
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

// ---------- 干跑：先在没有网络的命名空间里重新起一遍自己 ----------
const IN_NETNS = "OPENDOTS_E2E_M5_IN_NETNS";
if (dry && env[IN_NETNS] !== "1") {
  const probe = spawnSync("unshare", ["-rn", "sh", "-c", "ip link set lo up"], { stdio: "ignore" });
  if (probe.status !== 0) {
    console.error("建不了没有网络的命名空间（unshare -rn），停下：干跑不在能联网的地方跑真的 codex。");
    process.exit(3);
  }
  const root = realpathSync(mkdtempSync(join("/tmp", "opendots-e2e-m5-codex-dry-")));
  const runnerHome = join(root, "runner-home");
  mkdirSync(runnerHome, { recursive: true, mode: 0o700 });
  // 环境从零拼：HOME 是临时的，只带上这个脚本认的 OPENDOTS_E2E_* 变量
  const childEnv: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: runnerHome, LANG: "C.UTF-8", [IN_NETNS]: "1", OPENDOTS_E2E_M5_ROOT: root };
  for (const [k, v] of Object.entries(env)) if (k.startsWith("OPENDOTS_E2E_") && v !== undefined && k !== "OPENDOTS_E2E_CODEX_HOME") childEnv[k] = v;
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync("unshare", ["-rn", "sh", "-c", 'ip link set lo up && exec "$@"', "sh", process.execPath, ...process.execArgv, self], { stdio: "inherit", env: childEnv });
  process.exit(r.status ?? 1);
}

const hex = (n: number) => randomBytes(n).toString("hex");
const markers = (): CodexDotMarkers => {
  const tag = hex(3);
  return {
    tag,
    passphrase: `PASS-${hex(4).toUpperCase()}`,
    steer1: `STEER-${hex(3).toUpperCase()}`,
    steer2: `STEER-${hex(3).toUpperCase()}`,
    woTitle: `M5-只读看仓库-${tag}`,
    wo2Title: `M5-WO2-${tag}`,
    steerMemoTitle: `M5 插话测试 ${tag}`,
    restartMemoTitle: `M5 重启备忘 ${tag}`,
    readmeLine: `# m5 验收仓库 ${tag}`,
  };
};

let root: string;
if (dry) {
  root = env.OPENDOTS_E2E_M5_ROOT ?? "";
  if (!root.startsWith("/tmp/opendots-e2e-m5-codex-dry-") || !existsSync(root)) {
    console.error(`干跑的临时目录不对：${root}`);
    process.exit(2);
  }
} else {
  const base = env.OPENDOTS_E2E_M5_TMP || tmpdir();
  mkdirSync(base, { recursive: true });
  root = realpathSync(mkdtempSync(join(base, "opendots-e2e-m5-codex-")));
}
const totalTimeoutMs = dry ? Math.min(num("OPENDOTS_E2E_TIMEOUT_MIN", 20), 20) * 60_000 : num("OPENDOTS_E2E_TIMEOUT_MIN", 75) * 60_000;
const GRACE_MS = 5 * 60_000;
const say = (s: string) => console.error(s);

function hardExit(why: string, code: number): never {
  let removed = "已删掉主密钥";
  try {
    rmSync(join(root, "keys"), { recursive: true, force: true });
  } catch (e) {
    removed = `删主密钥失败（${(e as Error).message}），请手动删 ${join(root, "keys")}`;
  }
  say(`${why}：${removed}。没有照常收尾：报告可能没写，codex 进程可能还在。临时目录（看完请整个删掉）：${root}`);
  process.exit(code);
}

// Ctrl-C：不直接退出，让等待提前结束，照常关闭平台、写报告；再按一次就强制退出。SIGTERM、SIGHUP 直接这样退出。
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

let result: CodexDotResult;
try {
  const common = {
    root,
    totalTimeoutMs,
    model: env.OPENDOTS_E2E_M5_CODEX_MODEL || null,
    model2: env.OPENDOTS_E2E_M5_CODEX_MODEL2 || null,
    effort: env.OPENDOTS_E2E_M5_CODEX_EFFORT || null,
    resumeFailure: env.OPENDOTS_E2E_M5_CODEX_RESUME_FAIL !== "0",
    keepData: env.OPENDOTS_E2E_M5_KEEP_DATA === "1",
    markers: markers(),
    signal: ac.signal,
  };
  const bin = env.OPENDOTS_E2E_CODEX_BIN || null;
  if (bin && !isAbsolute(bin)) {
    console.error("OPENDOTS_E2E_CODEX_BIN 要是绝对路径");
    process.exit(2);
  }
  if (dry) {
    assertOffline();
    // 已经在命名空间里：直接跑 --version（临时 HOME、不存在的 CODEX_HOME）
    const vr = spawnSync(bin ?? "codex", ["--version"], { encoding: "utf8", timeout: 20_000, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: join(root, "runner-home"), CODEX_HOME: join(root, "no-codex-home") } });
    const version = /codex-cli\s+(\S+)/.exec(vr.stdout ?? "")?.[1] ?? null;
    const ids: DryBrainIds = { chiefId: null, specialistId: null, workspaceId: null };
    const brain = await DryBrain.start(common.markers, ids);
    const codexHome = join(root, "codex-home");
    writeDryCodexHome(codexHome, brain.fake.baseUrl);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    console.log(`干跑：codex ${version ?? "（没读到版本）"}，假 Responses 服务 ${brain.fake.baseUrl}，临时 CODEX_HOME ${codexHome}`);
    try {
      result = await runM5CodexDot({
        ...common,
        mode: "dry",
        codexHome,
        codexBinary: bin,
        hostEnv: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
        stepTimeoutMs: num("OPENDOTS_E2E_STEP_TIMEOUT_MIN", 2) * 60_000,
        maxDotTurns: num("OPENDOTS_E2E_M5_MAX_DOT_TURNS", 120),
        dry: { brain, ids, codexVersion: version },
      });
    } finally {
      await brain.fake.stop().catch(() => undefined);
    }
  } else {
    const codexHome = env.OPENDOTS_E2E_CODEX_HOME || join(homedir(), ".codex");
    if (!isAbsolute(codexHome) || !existsSync(codexHome)) {
      console.error(`CODEX_HOME ${codexHome} 不存在（OPENDOTS_E2E_CODEX_HOME 要是绝对路径）`);
      process.exit(2);
    }
    if (!authFilePresent(codexHome)) {
      console.error(`${codexHome} 里没有 auth.json：先在终端里 codex login（用 ChatGPT 登录）`);
      process.exit(2);
    }
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    result = await runM5CodexDot({
      ...common,
      mode: "real",
      codexHome,
      codexBinary: bin,
      // HOME 指到临时目录：平台不碰你的主目录；CODEX_HOME 由设置 codex.codexHome 给
      hostEnv: { ...pickHostEnv(env), HOME: home },
      stepTimeoutMs: num("OPENDOTS_E2E_STEP_TIMEOUT_MIN", 8) * 60_000,
      maxDotTurns: num("OPENDOTS_E2E_M5_MAX_DOT_TURNS", 60),
    });
  }
} catch (e) {
  say(`验收脚本出错，报告可能没写成：${(e as Error)?.stack ?? String(e)}\n临时目录（没有删，看完请整个删掉）：${root}`);
  process.exit(1);
}
process.exit(result.ok ? 0 : 1);
