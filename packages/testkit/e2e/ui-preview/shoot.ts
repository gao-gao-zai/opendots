// SPDX-License-Identifier: GPL-3.0-or-later
// 界面预览的截图：用无头 Chrome（/usr/bin/google-chrome --headless=new，走 CDP）按名字截画面（名字见 states.ts），
// 浅色、深色各一张，默认 1440×900，可以加 1024×768。文件名是 <画面>[-<标签>]-<light|dark>[-1024].png，
// 输出目录里另写一份 manifest.json（每张图的路由、最后的 hash、标题、页面上的错误提示、警告）。
//
// 用法（在仓库根目录）：
//   node packages/testkit/e2e/ui-preview/shoot.ts (--name <名字> | --state <state.json> | --self) --out <目录>
//        [--states <a,b,c | all | 名字=#/路由>] [--theme light|dark|both] [--1024] [--only-1024] [--size <宽>x<高>]
//        [--click <CSS 选择器>] [--hover <x>,<y>] [--eval <JS>] [--tag <标签>] [--list]
//   --name / --state：截一个已经在跑的预览实例（serve.ts 起的）；--self：自己起一个、截完关掉并删掉临时目录。
//   --states：逗号分隔；默认是 states.ts 里的 DEFAULT_STATES；all 是全部；"名字=#/路由" 临时加一个画面。
//   --click、--hover、--eval 对这次截的每个画面都生效（在画面自己的设置之后），一般和 --tag 一起用，比如
//     --states dot --hover 700,460 --tag hover   →  dot-hover-light.png、dot-hover-dark.png
//   --list：只列出所有画面和路由。
//
// Chrome 用临时的用户目录（截完删掉），代理指到不通的本机端口，不联网；只关自己起的那个 Chrome。不用 7787 端口。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Chrome, clickSelector, closePage, hover, openPage, openRoute, settle, type ColorScheme } from "./browser.ts";
import type { PreviewStateFile } from "./serve.ts";
import { startPreview, type Preview, type PreviewIds } from "./seed.ts";
import { DEFAULT_STATES, buildStates, type PreviewState } from "./states.ts";

const ROOT_PREFIX = "/tmp/opendots-ui-preview-";
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    "用法：node packages/testkit/e2e/ui-preview/shoot.ts (--name <名字> | --state <state.json> | --self) --out <目录> [--states a,b|all|名字=#/路由] [--theme light|dark|both] [--1024] [--only-1024] [--size 宽x高] [--click 选择器] [--hover x,y] [--eval JS] [--tag 标签] [--list]",
  );
  process.exit(2);
}

interface Size {
  width: number;
  height: number;
  suffix: string;
}

interface Args {
  source: { kind: "name"; name: string } | { kind: "state"; file: string } | { kind: "self" } | null;
  out: string | null;
  states: string[] | "all" | null;
  themes: ColorScheme[];
  sizes: Size[];
  click: string | null;
  hover: [number, number] | null;
  eval: string | null;
  tag: string | null;
  list: boolean;
}

function sizeOf(w: number, h: number): Size {
  return { width: w, height: h, suffix: w === 1440 && h === 900 ? "" : w === 1024 && h === 768 ? "-1024" : `-${w}x${h}` };
}

function parseArgs(argv: string[]): Args {
  const a: Args = { source: null, out: null, states: null, themes: ["light", "dark"], sizes: [], click: null, hover: null, eval: null, tag: null, list: false };
  let add1024 = false;
  let only1024 = false;
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined || (v.startsWith("--") && v.length > 2)) usage(`${x} 后面要跟一个值`);
      return v;
    };
    if (x === "--name") {
      const n = value();
      if (!NAME_RE.test(n)) usage(`名字不对：${n}`);
      a.source = { kind: "name", name: n };
    } else if (x === "--state") a.source = { kind: "state", file: resolve(value()) };
    else if (x === "--self") a.source = { kind: "self" };
    else if (x === "--out") a.out = resolve(value());
    else if (x === "--states") {
      const v = value();
      a.states = v === "all" ? "all" : v.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (x === "--theme") {
      const v = value();
      if (v === "both") a.themes = ["light", "dark"];
      else if (v === "light" || v === "dark") a.themes = [v];
      else usage(`--theme 只能是 light、dark、both：${v}`);
    } else if (x === "--1024") add1024 = true;
    else if (x === "--only-1024") only1024 = true;
    else if (x === "--size") {
      const m = /^(\d{3,4})x(\d{3,4})$/.exec(value());
      if (!m) usage("--size 要写成 宽x高，比如 1280x800");
      a.sizes.push(sizeOf(Number(m[1]), Number(m[2])));
    } else if (x === "--click") a.click = value();
    else if (x === "--hover") {
      const m = /^(\d+),(\d+)$/.exec(value());
      if (!m) usage("--hover 要写成 x,y，比如 700,460");
      a.hover = [Number(m[1]), Number(m[2])];
    } else if (x === "--eval") a.eval = value();
    else if (x === "--tag") {
      const t = value();
      if (!/^[A-Za-z0-9_-]+$/.test(t)) usage(`标签只能用字母、数字、- 和 _：${t}`);
      a.tag = t;
    } else if (x === "--list") a.list = true;
    else if (x === "--help" || x === "-h") usage();
    else usage(`不认识的参数：${x}`);
  }
  if (a.sizes.length === 0) a.sizes = only1024 ? [sizeOf(1024, 768)] : add1024 ? [sizeOf(1440, 900), sizeOf(1024, 768)] : [sizeOf(1440, 900)];
  else if (add1024) a.sizes.push(sizeOf(1024, 768));
  if (!a.source) usage("要给 --name、--state 或 --self");
  if (!a.out && !a.list) usage("要给 --out <目录>");
  return a;
}

interface Target {
  baseUrl: string;
  cookie: { name: string; value: string };
  storyNowMs: number;
  ids: PreviewIds;
}

function loadState(file: string): Target {
  let s: PreviewStateFile;
  try {
    s = JSON.parse(readFileSync(file, "utf8")) as PreviewStateFile;
  } catch (e) {
    usage(`读不到 ${file}：${e instanceof Error ? e.message : String(e)}（预览实例起来了吗？）`);
  }
  // live 模式下平台的时钟一直在走：浏览器的时间跟着它。
  const nowMs = s.clockMode === "live" ? s.storyNowMs + (Date.now() - s.readyAtMs) : s.storyNowMs;
  return { baseUrl: s.baseUrl, cookie: s.cookie, storyNowMs: nowMs, ids: s.ids };
}

/** 要截的画面：名字 → 设置。 */
function pickStates(a: Args, all: Record<string, PreviewState>): [string, PreviewState][] {
  const names = a.states === "all" ? Object.keys(all) : (a.states ?? DEFAULT_STATES);
  return names.map((n): [string, PreviewState] => {
    const eq = n.indexOf("=");
    if (eq > 0) {
      const name = n.slice(0, eq);
      if (!/^[A-Za-z0-9_-]+$/.test(name)) usage(`画面名字只能用字母、数字、- 和 _：${name}`);
      return [name, { route: n.slice(eq + 1), note: "（命令行临时加的）" }];
    }
    const s = all[n];
    if (!s) usage(`没有这个画面：${n}。有这些：${Object.keys(all).join(" ")}`);
    return [n, s];
  });
}

interface ShotRecord {
  file: string;
  state: string;
  theme: ColorScheme;
  width: number;
  height: number;
  route: string;
  finalHash: string;
  title: string;
  alerts: string[];
  warnings: string[];
}

const args = parseArgs(process.argv.slice(2));
const log = (line: string) => console.log(line);

let preview: Preview | null = null;
let selfRoot: string | null = null;
let chrome: Chrome | null = null;
let stopping = false;
const cleanup = async () => {
  if (chrome) await chrome.close().catch(() => {});
  chrome = null;
  if (preview) await Promise.race([preview.close(), new Promise((r) => setTimeout(r, 20_000).unref())]).catch(() => {});
  preview = null;
  if (selfRoot) rmSync(selfRoot, { recursive: true, force: true });
  selfRoot = null;
};
const onSignal = () => {
  if (stopping) return;
  stopping = true;
  log("收到中断，关掉 Chrome 和自己起的实例…");
  void cleanup().then(() => process.exit(130));
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);
// 意外出错也要关掉自己起的 Chrome（不然它会留在后台）。
const onCrash = (e: unknown) => {
  console.error(`出错了：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  if (stopping) return;
  stopping = true;
  void cleanup().then(() => process.exit(1));
};
process.on("uncaughtException", onCrash);
process.on("unhandledRejection", onCrash);

let target: Target;
const src = args.source!;
if (src.kind === "self") {
  const webDist = fileURLToPath(new URL("../../../web/dist", import.meta.url));
  selfRoot = `${ROOT_PREFIX}shoot-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  mkdirSync(selfRoot);
  log(`正在起预览实例、灌数据（${selfRoot}）…`);
  try {
    preview = await startPreview({ root: selfRoot, port: 0, staticDir: webDist, log: (l) => log(`  ${l}`) });
  } catch (e) {
    console.error(`灌数据失败：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    await cleanup();
    process.exit(1);
  }
  preview.startClock("frozen");
  target = { baseUrl: preview.baseUrl, cookie: preview.cookie, storyNowMs: preview.storyNowMs, ids: preview.ids };
} else target = loadState(src.kind === "name" ? join(`${ROOT_PREFIX}${src.name}`, "state.json") : src.file);

const all = buildStates(target.ids);
if (args.list) {
  for (const [n, s] of Object.entries(all)) log(`${n.padEnd(24)} ${s.route}${s.click ? `  （点 ${s.click}）` : ""}\n${" ".repeat(25)}${s.note}`);
  await cleanup();
  process.exit(0);
}
const picked = pickStates(args, all);

let code = 0;
const records: ShotRecord[] = [];
try {
  // 先确认 Cookie 有效（预览实例在跑、会话没失效）。
  // 不用 instanceof Response：--self 时测试工具换过全局的 fetch，返回的不是这个 Response 类。
  const probe: unknown = await fetch(`${target.baseUrl}/api/v1/dots`, { headers: { cookie: `${target.cookie.name}=${target.cookie.value}` } }).catch((e: unknown) => e);
  const status = typeof probe === "object" && probe !== null && "status" in probe ? Number(probe.status) : null;
  if (status !== 200) {
    throw new Error(`连不上预览实例或会话无效（${status !== null ? `HTTP ${status}` : String(probe)}）：${target.baseUrl}`);
  }
  mkdirSync(args.out!, { recursive: true });
  chrome = await Chrome.launch({ width: 1440, height: 900 });
  for (const size of args.sizes) {
    for (const theme of args.themes) {
      for (const [name, st] of picked) {
        const file = `${name}${args.tag ? `-${args.tag}` : ""}-${theme}${size.suffix}.png`;
        const warnings: string[] = [];
        // 每个画面一个新标签页，截完关掉（见 browser.ts 的 openRoute）。
        const page = await openPage(chrome, { baseUrl: target.baseUrl, cookie: target.cookie, theme, width: size.width, height: size.height, nowMs: target.storyNowMs });
        try {
          await openRoute(page, target.baseUrl, st.route);
          let s = await settle(page);
          const clicks = [st.click, args.click].filter((x): x is string => !!x);
          for (const sel of clicks) {
            if (await clickSelector(page, sel)) s = await settle(page);
            else warnings.push(`找不到要点的元素：${sel}`);
          }
          for (const js of [st.script, args.eval].filter((x): x is string => !!x)) {
            await page.evaluate(js);
            s = await settle(page);
          }
          const hv = args.hover ?? st.hover;
          if (hv) await hover(page, hv[0], hv[1]);
          if (s.unsettled) warnings.push("等了 15 秒页面还在变（照样截了）");
          await page.screenshot(join(args.out!, file));
          records.push({ file, state: name, theme, width: size.width, height: size.height, route: st.route, finalHash: s.hash, title: s.title, alerts: s.alerts, warnings });
          log(`  ${file}  ${s.title || "（没有标题）"}${s.alerts.length ? `  错误提示：${s.alerts.join(" / ")}` : ""}${warnings.length ? `  警告：${warnings.join("；")}` : ""}`);
        } catch (e) {
          code = 1;
          const msg = e instanceof Error ? e.message : String(e);
          records.push({ file, state: name, theme, width: size.width, height: size.height, route: st.route, finalHash: "", title: "", alerts: [], warnings: [...warnings, `截图失败：${msg}`] });
          console.error(`  ${file} 截图失败：${msg}`);
        } finally {
          await closePage(page);
        }
      }
    }
  }
} catch (e) {
  code = 1;
  console.error(`截图失败：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
} finally {
  await cleanup();
}

if (args.out && records.length > 0) {
  // 合进已有的 manifest.json（同名文件的记录换成这次的）。
  const manifestFile = join(args.out, "manifest.json");
  let old: ShotRecord[] = [];
  try {
    old = (JSON.parse(readFileSync(manifestFile, "utf8")) as { shots: ShotRecord[] }).shots;
  } catch {}
  const byFile = new Map(old.map((r) => [r.file, r]));
  for (const r of records) byFile.set(r.file, r);
  writeFileSync(manifestFile, `${JSON.stringify({ baseUrl: target.baseUrl, storyNowMs: target.storyNowMs, shots: [...byFile.values()] }, null, 2)}\n`);
  log(`截了 ${records.filter((r) => !r.warnings.some((w) => w.startsWith("截图失败"))).length} 张，放在 ${args.out}`);
}
process.exit(code);
