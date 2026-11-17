// SPDX-License-Identifier: GPL-3.0-or-later
// 界面预览：起一个灌好假数据的 OpenDots（数据见 seed.ts），给改网页界面时看效果、截图用。
//
// 用法（在仓库根目录；先 pnpm build:web）：
//   node packages/testkit/e2e/ui-preview/serve.ts [--name <名字>] [--port <端口>] [--web-dist <目录>] [--live-clock] [--detach]
//       灌好数据后一直开着。临时目录是 /tmp/opendots-ui-preview-<名字>/（没给名字就随机起一个），里面有数据目录、主密钥、
//       项目仓库和 state.json（地址、Cookie、配对链接、编号、画面 → 路由的表）。端口默认随便找一个空闲的（7787 不能用）。
//       网页默认用 packages/web/dist；构建一次以后服务每次请求都重新读文件，重新 pnpm build:web 刷新页面就能看到。
//       --detach：在后台起，等数据灌好、写出 state.json 再返回（日志在 /tmp/opendots-ui-preview-<名字>.log）。
//       --live-clock：平台的时钟跟着真实时间走（默认几乎冻结在故事里的"今天 10:05"，截图每次都一样）。
//       前台运行时输入 p 回车换一个新的一次性配对链接；Ctrl-C 或 SIGTERM 关掉平台、删掉临时目录。
//   node packages/testkit/e2e/ui-preview/serve.ts --stop --name <名字>     （或 --stop <临时目录>）
//       停掉那个预览实例（只停 state 里记的、命令行确实是本脚本的进程），删掉它的临时目录。
//   node packages/testkit/e2e/ui-preview/serve.ts --pair --name <名字>
//       给在跑的实例换一个新的配对链接（写回 state.json 并打印）。
//   node packages/testkit/e2e/ui-preview/serve.ts --list
//       列出 /tmp 下的预览实例。
//
// 安全：不调用任何模型、不联网；只监听 127.0.0.1；不用 7787 端口、不碰 /tmp/opendots-preview；
// 不读写主目录（平台看到的 HOME、git 的配置都在临时目录里）。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { startPreview, type Preview, type PreviewIds } from "./seed.ts";
import { buildStates, type PreviewState } from "./states.ts";

const RESERVED_PORT = 7787;
const ROOT_PREFIX = "/tmp/opendots-ui-preview-";
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const SCRIPT = fileURLToPath(import.meta.url);

/** state.json 的内容。 */
export interface PreviewStateFile {
  pid: number;
  name: string;
  root: string;
  baseUrl: string;
  port: number;
  /** 截图、脚本用的网页会话（HttpOnly Cookie，一年有效）。 */
  cookie: { name: string; value: string };
  /** 一次性配对链接（给自己的浏览器用；用过一次就失效，用 --pair 换新的）。 */
  pairingUrl: string;
  /** 故事里的"现在"：浏览器的时间要拨到这里，"今天 09:14"才对得上。 */
  storyNow: string;
  storyNowMs: number;
  clockMode: "frozen" | "live";
  /** 截图里的时间从这个真实时刻开始算（live 模式下平台时钟 = storyNowMs + (现在 - 这个时刻)）。 */
  readyAtMs: number;
  webDist: string | null;
  ids: PreviewIds;
  states: Record<string, PreviewState>;
}

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    [
      "用法：",
      "  node packages/testkit/e2e/ui-preview/serve.ts [--name <名字>] [--port <端口>] [--web-dist <目录>] [--live-clock] [--detach]",
      "  node packages/testkit/e2e/ui-preview/serve.ts --stop (--name <名字> | <临时目录>)",
      "  node packages/testkit/e2e/ui-preview/serve.ts --pair (--name <名字> | <临时目录>)",
      "  node packages/testkit/e2e/ui-preview/serve.ts --list",
    ].join("\n"),
  );
  process.exit(2);
}

interface Args {
  mode: "serve" | "stop" | "pair" | "list";
  name: string | null;
  dir: string | null;
  port: number;
  webDist: string | null;
  live: boolean;
  detach: boolean;
  useRoot: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { mode: "serve", name: null, dir: null, port: 0, webDist: fileURLToPath(new URL("../../../web/dist", import.meta.url)), live: false, detach: false, useRoot: false };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) usage(`${x} 后面要跟一个值`);
      return v;
    };
    if (x === "--name") a.name = value();
    else if (x === "--port") {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 0 || n > 65535) usage(`端口不对：${argv[i]}`);
      a.port = n;
    } else if (x === "--web-dist") a.webDist = resolve(value());
    else if (x === "--no-web") a.webDist = null;
    else if (x === "--live-clock") a.live = true;
    else if (x === "--detach") a.detach = true;
    else if (x === "--use-root") a.useRoot = true;
    else if (x === "--stop") a.mode = "stop";
    else if (x === "--pair") a.mode = "pair";
    else if (x === "--list") a.mode = "list";
    else if (x === "--help" || x === "-h") usage();
    else if (!x.startsWith("--") && a.dir === null) a.dir = x;
    else usage(`不认识的参数：${x}`);
  }
  if (a.name !== null && !NAME_RE.test(a.name)) usage(`名字只能用字母、数字、- 和 _（最多 48 个字符）：${a.name}`);
  if (a.port === RESERVED_PORT) usage(`端口 ${RESERVED_PORT} 留给别的预览服务，不能用`);
  return a;
}

/** 临时目录：只接受 /tmp/opendots-ui-preview-<名字>（防止删错目录）。 */
function rootOf(a: Args): string {
  if (a.name) return ROOT_PREFIX + a.name;
  if (a.dir) {
    const d = resolve(a.dir).replace(/\/(state\.json)?$/, "");
    const name = d.startsWith(ROOT_PREFIX) ? d.slice(ROOT_PREFIX.length) : "";
    if (!NAME_RE.test(name)) usage(`不是预览实例的临时目录（要是 ${ROOT_PREFIX}<名字>）：${a.dir}`);
    return d;
  }
  usage("要给 --name <名字> 或临时目录");
}

function randomName(): string {
  const t = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}

function readState(root: string): PreviewStateFile | null {
  try {
    return JSON.parse(readFileSync(join(root, "state.json"), "utf8")) as PreviewStateFile;
  } catch {
    return null;
  }
}

function readPid(root: string): number | null {
  try {
    const n = Number(readFileSync(join(root, "serve.pid"), "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** 这个进程还在、并且确实是本脚本（防止 pid 被别的进程复用后误杀）。 */
function isOurs(pid: number): boolean {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return cmd.some((x) => x.endsWith("ui-preview/serve.ts"));
  } catch {
    return false;
  }
}

async function waitFor(what: string, check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (check()) return true;
  console.error(`等不到：${what}（${timeoutMs / 1000} 秒）`);
  return false;
}

function writeStateFile(root: string, s: PreviewStateFile): void {
  const tmp = join(root, "state.json.tmp");
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(tmp, join(root, "state.json"));
}

function printReady(s: PreviewStateFile): void {
  console.log(
    [
      "",
      `界面预览已经起来了：${s.baseUrl}`,
      `  临时目录：${s.root}`,
      `  state.json：${join(s.root, "state.json")}`,
      `  故事里的"现在"：${s.storyNow}（时钟：${s.clockMode === "frozen" ? "几乎冻结" : "跟着真实时间走"}）`,
      `  配对链接（一次性）：${s.pairingUrl}`,
      `  Cookie：${s.cookie.name}=${s.cookie.value}`,
      `  画面：${Object.keys(s.states).join(" ")}`,
      `  截图：node packages/testkit/e2e/ui-preview/shoot.ts --name ${s.name} --out <目录>`,
      `  停止：node packages/testkit/e2e/ui-preview/serve.ts --stop --name ${s.name}`,
      "",
    ].join("\n"),
  );
}

// ---------------- --list / --stop / --pair ----------------

async function list(): Promise<void> {
  const dirs = readdirSync("/tmp").filter(
    (d) => d.startsWith("opendots-ui-preview-") && NAME_RE.test(d.slice("opendots-ui-preview-".length)) && existsSync(join("/tmp", d, "serve.pid")),
  );
  if (dirs.length === 0) console.log("没有预览实例。");
  for (const d of dirs) {
    const root = join("/tmp", d);
    const pid = readPid(root);
    const s = readState(root);
    const alive = pid !== null && isOurs(pid);
    console.log(`${d.slice("opendots-ui-preview-".length)}\t${alive ? `在跑（pid ${pid}）` : "没在跑"}\t${s?.baseUrl ?? "（还没灌好或已经坏了）"}\t${root}`);
  }
}

async function stop(root: string): Promise<number> {
  if (!existsSync(root)) {
    console.log(`${root} 不存在，不用停。`);
    return 0;
  }
  const pid = readPid(root);
  if (pid !== null && isOurs(pid)) {
    process.kill(pid, "SIGTERM");
    const gone = await waitFor(`预览进程 ${pid} 退出`, () => !isOurs(pid), 30_000);
    if (!gone) {
      console.error(`进程 ${pid} 30 秒没退出，强制结束。`);
      process.kill(pid, "SIGKILL");
      await waitFor(`预览进程 ${pid} 退出`, () => !isOurs(pid), 5_000);
    }
  } else if (pid !== null) console.log(`进程 ${pid} 已经不在了（或不是预览脚本），只删临时目录。`);
  rmSync(root, { recursive: true, force: true });
  rmSync(`${root}.log`, { force: true });
  console.log(`停了，删掉了 ${root}`);
  return 0;
}

async function pair(root: string): Promise<number> {
  const pid = readPid(root);
  const before = readState(root);
  if (pid === null || !isOurs(pid) || !before) {
    console.error(`${root} 里没有在跑的预览实例。`);
    return 1;
  }
  process.kill(pid, "SIGUSR1");
  const ok = await waitFor("新的配对链接写进 state.json", () => (readState(root)?.pairingUrl ?? before.pairingUrl) !== before.pairingUrl, 10_000);
  if (!ok) return 1;
  console.log(readState(root)!.pairingUrl);
  return 0;
}

// ---------------- --detach ----------------

async function detach(a: Args): Promise<number> {
  const name = a.name ?? randomName();
  const root = ROOT_PREFIX + name;
  try {
    mkdirSync(root);
  } catch {
    console.error(`${root} 已经存在：先 --stop --name ${name}，或者换个名字。`);
    return 1;
  }
  // 日志放在临时目录旁边（实例起不来时临时目录会被删掉，日志还要留着看）；--stop 时一起删。
  const logFile = `${root}.log`;
  const fd = openSync(logFile, "a");
  const args = process.argv.slice(2).filter((x) => x !== "--detach");
  if (!a.name) args.push("--name", name);
  args.push("--use-root");
  const child = spawn(process.execPath, [...process.execArgv, SCRIPT, ...args], { detached: true, stdio: ["ignore", fd, fd], cwd: process.cwd(), env: process.env });
  let exited: string | null = null;
  child.on("exit", (code, signal) => (exited = `退出码 ${code ?? "无"}，信号 ${signal ?? "无"}`));
  child.unref();
  console.log(`在后台起预览实例（pid ${child.pid}），日志：${logFile}`);
  const ok = await waitFor("数据灌好、写出 state.json", () => exited !== null || readState(root) !== null, 180_000);
  const s = readState(root);
  if (!ok || !s) {
    let tail = "";
    try {
      tail = readFileSync(logFile, "utf8").slice(-3000);
    } catch {}
    console.error(`预览实例没起来${exited ? `（${exited}）` : ""}。日志最后几行：\n${tail}`);
    if (!exited && child.pid) process.kill(child.pid, "SIGTERM");
    if (exited) {
      rmSync(root, { recursive: true, force: true });
      rmSync(logFile, { force: true });
    }
    return 1;
  }
  printReady(s);
  return 0;
}

// ---------------- 前台运行 ----------------

async function serve(a: Args): Promise<void> {
  if (a.webDist && !existsSync(a.webDist)) usage(`还没有构建网页（${a.webDist} 不存在）：先运行 pnpm build:web，或者加 --no-web。`);
  const name = a.name ?? randomName();
  const root = ROOT_PREFIX + name;
  if (a.useRoot) {
    if (!existsSync(root)) usage(`--use-root：${root} 不存在`);
  } else {
    try {
      mkdirSync(root);
    } catch {
      usage(`${root} 已经存在：先 --stop --name ${name}，或者换个名字。`);
    }
  }
  writeFileSync(join(root, "serve.pid"), `${process.pid}\n`);
  const log = (line: string) => console.log(line);
  let preview: Preview | null = null;
  let closing = false;
  const shutdown = async (code: number) => {
    if (closing) return;
    closing = true;
    log("正在关闭预览实例、删掉临时目录…");
    rl?.close();
    // 平台关不干净也照样删目录、退出（最多等 20 秒）。
    if (preview) await Promise.race([preview.close(), new Promise((r) => setTimeout(r, 20_000).unref())]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    // 后台起的实例正常退出时连日志一起删；出错时留着给 --detach 的那一头看（它看完会删）。
    if (a.useRoot && code === 0) rmSync(`${root}.log`, { force: true });
    log(`删掉了 ${root}`);
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGHUP", () => void shutdown(0));
  process.on("uncaughtException", (e) => {
    console.error(`出错了：${e.stack ?? e.message}`);
    void shutdown(1);
  });
  let rl: ReturnType<typeof createInterface> | null = null;

  log(`正在起预览实例、灌数据（临时目录 ${root}）…`);
  const t0 = Date.now();
  try {
    preview = await startPreview({ root, port: a.port, staticDir: a.webDist, log: (l) => log(`  ${l}`) });
  } catch (e) {
    console.error(`灌数据失败：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    await shutdown(1);
    return;
  }
  log(`数据灌好了（${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
  const diag = preview.diagnostics;
  if (diag.pendingRules.length > 0) log(`  注意：没用上的规则：${diag.pendingRules.join("、")}`);
  for (const w of diag.warnings) log(`  注意：${w}`);
  if (diag.unmatched.length > 0) log(`  没有专门规则、按默认话术回复的批次：\n${diag.unmatched.map((u) => `    ${u.dot} [${u.kinds.join(",")}] ${u.text}`).join("\n")}`);
  const mode = a.live ? "live" : "frozen";
  preview.startClock(mode);
  const p = preview;
  const state: PreviewStateFile = {
    pid: process.pid,
    name,
    root,
    baseUrl: p.baseUrl,
    port: p.port,
    cookie: p.cookie,
    pairingUrl: p.pairingUrl(),
    storyNow: new Date(p.storyNowMs + 8 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "+08:00"),
    storyNowMs: p.storyNowMs,
    clockMode: mode,
    readyAtMs: Date.now(),
    webDist: a.webDist,
    ids: p.ids,
    states: buildStates(p.ids),
  };
  writeStateFile(root, state);
  printReady(state);
  log(`READY ${join(root, "state.json")}`);

  const newLink = () => {
    state.pairingUrl = p.pairingUrl();
    writeStateFile(root, state);
    log(`新的配对链接：${state.pairingUrl}`);
  };
  process.on("SIGUSR1", newLink);
  rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (line.trim().toLowerCase() === "p") newLink();
  });
  // stdin 关了（在后台跑）不退出，等 Ctrl-C、SIGTERM 或 --stop。
}

const args = parseArgs(process.argv.slice(2));
if (args.mode === "list") await list();
else if (args.mode === "stop") process.exit(await stop(rootOf(args)));
else if (args.mode === "pair") process.exit(await pair(rootOf(args)));
else if (args.detach) process.exit(await detach(args));
else await serve(args);
