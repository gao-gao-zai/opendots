// SPDX-License-Identifier: GPL-3.0-or-later
// 无头 Chrome 截图：起一个 google-chrome（--headless=new，临时的 --user-data-dir，--remote-debugging-port=0），
// 从 DevToolsActivePort 读到调试端口，用 Node 自带的 WebSocket 说 Chrome DevTools Protocol（不加依赖）。
// Chrome 只用来打开本机的演示实例：代理指到一个不通的本机端口（回环地址不走代理），后台联网的功能都关掉，
// 访问外网的请求一律失败，不会下载任何东西。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHROME_BINARY = "/usr/bin/google-chrome";

/** 等一个条件成立：每 intervalMs 检查一次，最多 timeoutMs，超时抛错（不是无限地睡）。 */
export async function waitUntil<T>(what: string, check: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs: number, intervalMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等不到：${what}（${timeoutMs} 毫秒）`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
  sessionId?: string;
}

/** 一条到浏览器的 CDP 连接（flatten 模式：页面的命令带 sessionId）。 */
class Cdp {
  private readonly ws: WebSocket;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void; method: string }>();
  private readonly listeners = new Set<(m: CdpMessage) => void>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data)) as CdpMessage;
      if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(`${p.method}：${m.error.message}`));
        else p.resolve(m.result ?? {});
        return;
      }
      for (const l of this.listeners) l(m);
    });
    ws.addEventListener("close", () => {
      for (const p of this.pending.values()) p.reject(new Error(`${p.method}：连接断了`));
      this.pending.clear();
    });
  }

  static connect(url: string, timeoutMs = 10_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`连不上 Chrome 的调试端口 ${url}`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new Cdp(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`连不上 Chrome 的调试端口 ${url}`));
      });
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}：${timeoutMs} 毫秒没有回应`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** 等一个事件（只看这个会话的）。 */
  once(method: string, sessionId: string, timeoutMs: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(l);
        reject(new Error(`等不到事件 ${method}`));
      }, timeoutMs);
      const l = (m: CdpMessage) => {
        if (m.method !== method || m.sessionId !== sessionId) return;
        clearTimeout(timer);
        this.listeners.delete(l);
        resolve(m.params ?? {});
      };
      this.listeners.add(l);
    });
  }

  close(): void {
    this.ws.close();
  }
}

export type ColorScheme = "light" | "dark";

/** 页面：截图前等到内容出来、没有"加载中…"、连着两次检查文字都没变。 */
export class Page {
  private readonly cdp: Cdp;
  private readonly sessionId: string;

  constructor(cdp: Cdp, sessionId: string) {
    this.cdp = cdp;
    this.sessionId = sessionId;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.cdp.send(method, params, this.sessionId);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const r = (await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (r.exceptionDetails) throw new Error(`页面里执行出错：${r.exceptionDetails.text ?? ""}`);
    return r.result?.value as T;
  }

  async setup(width: number, height: number): Promise<void> {
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await this.send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Shanghai" });
    await this.send("Emulation.setLocaleOverride", { locale: "zh-CN" });
  }

  async colorScheme(scheme: ColorScheme): Promise<void> {
    await this.send("Emulation.setEmulatedMedia", { media: "screen", features: [{ name: "prefers-color-scheme", value: scheme }] });
  }

  /** 整页导航（比如配对链接），等 load。 */
  async load(url: string, timeoutMs = 20_000): Promise<void> {
    const loaded = this.cdp.once("Page.loadEventFired", this.sessionId, timeoutMs);
    const r = (await this.send("Page.navigate", { url })) as { errorText?: string };
    if (r.errorText) throw new Error(`打不开 ${url}：${r.errorText}`);
    await loaded;
  }

  /** 换 hash（单页应用里不重新加载），再等页面稳定。 */
  async go(hash: string, timeoutMs = 20_000): Promise<PageState> {
    await this.evaluate(`(location.hash = ${JSON.stringify(hash)}, true)`);
    return this.settle(hash, timeoutMs);
  }

  /** 等：hash 对了、主区域有内容、没有"加载中…"、字体加载完、连着两次（间隔 250 毫秒）文字和元素数都没变。 */
  async settle(hash: string, timeoutMs = 20_000): Promise<PageState> {
    let last = "";
    let same = 0;
    return waitUntil(
      `页面 ${hash} 加载完`,
      async () => {
        const s = await this.evaluate<PageState>(`(async () => {
          await document.fonts.ready;
          const main = document.querySelector("main") ?? document.body;
          const text = main.innerText;
          const loading = [...document.querySelectorAll(".empty")].some((e) => e.textContent.includes("加载中"));
          const alerts = [...document.querySelectorAll("[role=alert], .error-box")].map((e) => e.textContent.trim()).filter(Boolean).slice(0, 5);
          return { hash: location.hash, textLength: text.trim().length, loading, alerts, sig: text.length + ":" + document.querySelectorAll("*").length, title: (main.querySelector("h1,h2")?.textContent ?? "").trim() };
        })()`);
        const ready = s.hash === hash && s.textLength > 0 && !s.loading;
        if (!ready) {
          same = 0;
          return null;
        }
        same = s.sig === last ? same + 1 : 0;
        last = s.sig;
        return same >= 2 ? s : null;
      },
      timeoutMs,
      250,
    );
  }

  async screenshot(file: string): Promise<void> {
    const r = (await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false })) as { data: string };
    writeFileSync(file, Buffer.from(r.data, "base64"));
  }
}

export interface PageState {
  hash: string;
  textLength: number;
  loading: boolean;
  alerts: string[];
  sig: string;
  title: string;
}

/** 起一个无头 Chrome；close() 结束它、删掉临时的用户目录。 */
export class Chrome {
  private readonly child: ChildProcess;
  private readonly userDataDir: string;
  private readonly cdp: Cdp;
  private closed = false;

  private constructor(child: ChildProcess, userDataDir: string, cdp: Cdp) {
    this.child = child;
    this.userDataDir = userDataDir;
    this.cdp = cdp;
  }

  static async launch(opts: { width: number; height: number; binary?: string }): Promise<Chrome> {
    const userDataDir = mkdtempSync(join(tmpdir(), "opendots-demo-chrome-"));
    const args = [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--hide-scrollbars",
      `--window-size=${opts.width},${opts.height}`,
      `--user-data-dir=${userDataDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-domain-reliability",
      "--disable-client-side-phishing-detection",
      "--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication",
      "--no-pings",
      "--metrics-recording-only",
      "--mute-audio",
      "--lang=zh-CN",
      // 外网一律不通：代理指到本机不监听的端口；回环地址（演示实例）默认不走代理。
      "--proxy-server=http://127.0.0.1:9",
      "about:blank",
    ];
    // HOME、XDG 目录也指到临时目录：Chrome 不往用户主目录写证书库（~/.pki）、缓存和配置。
    const home = join(userDataDir, "home");
    mkdirSync(home, { recursive: true });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), TZ: "Asia/Shanghai", LANG: "zh_CN.UTF-8" };
    const child = spawn(opts.binary ?? CHROME_BINARY, args, { stdio: ["ignore", "ignore", "pipe"], env });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-4000);
    });
    let exited: string | null = null;
    child.on("exit", (code, signal) => (exited = `退出码 ${code ?? "无"}，信号 ${signal ?? "无"}`));
    child.on("error", (e) => (exited = e.message));
    try {
      const portFile = join(userDataDir, "DevToolsActivePort");
      const [port, path] = await waitUntil(
        "Chrome 写出 DevToolsActivePort",
        () => {
          if (exited) throw new Error(`Chrome 没起来（${exited}）：${stderr.slice(-800)}`);
          try {
            const lines = readFileSync(portFile, "utf8").trim().split("\n");
            return lines.length >= 2 && lines[0] && lines[1] ? (lines as [string, string]) : null;
          } catch {
            return null;
          }
        },
        20_000,
      );
      const cdp = await Cdp.connect(`ws://127.0.0.1:${port}${path}`);
      return new Chrome(child, userDataDir, cdp);
    } catch (e) {
      child.kill("SIGKILL");
      rmSync(userDataDir, { recursive: true, force: true });
      throw e;
    }
  }

  async newPage(width: number, height: number): Promise<Page> {
    const { targetId } = (await this.cdp.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
    const { sessionId } = (await this.cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
    const page = new Page(this.cdp, sessionId);
    await page.setup(width, height);
    return page;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.cdp.send("Browser.close", {}, undefined, 5_000).catch(() => {});
    this.cdp.close();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const gone = new Promise<void>((r) => this.child.once("exit", () => r()));
      const timer = setTimeout(() => this.child.kill("SIGKILL"), 5_000);
      await gone;
      clearTimeout(timer);
    }
    rmSync(this.userDataDir, { recursive: true, force: true });
  }
}
