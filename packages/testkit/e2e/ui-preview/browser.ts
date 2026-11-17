// SPDX-License-Identifier: GPL-3.0-or-later
// 截图用的浏览器小工具：在演示实例的无头 Chrome（demo-ui/chrome.ts）上加几件预览要的事——
// 带上网页会话的 Cookie（不用配对）、页面脚本运行前写好主题（localStorage 的 opendots-theme）并模拟系统配色、
// 把浏览器的时间拨到故事里的"现在"、等页面稳定、点元素、鼠标悬停。
import { Chrome, waitUntil, type ColorScheme, type Page } from "../demo-ui/chrome.ts";

export { Chrome, type ColorScheme };

export interface PageOptions {
  baseUrl: string;
  cookie: { name: string; value: string };
  theme: ColorScheme;
  width: number;
  height: number;
  /** 浏览器里 Date.now() 要等于的时刻（故事里的"现在"）。 */
  nowMs: number;
}

/**
 * 页面脚本运行前执行：写主题；把 Date 换成拨过的版本（只改"现在"，别的照旧）。
 * 每次打开新页面都从 nowMs 开始走，所以每张截图里的时间都一样。
 */
function initScript(theme: ColorScheme, nowMs: number): string {
  return `(() => {
  try { localStorage.setItem("opendots-theme", ${JSON.stringify(theme)}); } catch {}
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);
  const offset = ${nowMs} - realNow();
  function FakeDate(...args) {
    if (!new.target) return new RealDate(realNow() + offset).toString();
    return args.length === 0 ? new RealDate(realNow() + offset) : new RealDate(...args);
  }
  FakeDate.prototype = RealDate.prototype;
  FakeDate.now = () => realNow() + offset;
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  globalThis.Date = FakeDate;
})();`;
}

/** 开一个页面：尺寸、时区、语言、Cookie、主题、时间都设好。 */
export async function openPage(chrome: Chrome, o: PageOptions): Promise<Page> {
  const page = await chrome.newPage(o.width, o.height);
  await page.send("Network.enable");
  await page.send("Network.setCookie", { name: o.cookie.name, value: o.cookie.value, url: o.baseUrl, path: "/", httpOnly: true, sameSite: "Strict" });
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: initScript(o.theme, o.nowMs) });
  // 界面不认 opendots-theme 时也能出深色：同时模拟系统配色。
  await page.colorScheme(o.theme);
  return page;
}

/**
 * 整页导航到 url，轮询到 location.href 对上、document.readyState 是 complete（导航中执行失败就再等）。
 * 不用 Page.loadEventFired：导航出错时那个等待会变成没人接的 Promise 拒绝。
 */
async function navigate(page: Page, url: string, timeoutMs = 20_000): Promise<void> {
  const r = (await page.send("Page.navigate", { url })) as { errorText?: string };
  if (r.errorText) throw new Error(`打不开 ${url}：${r.errorText}`);
  await waitUntil(
    `打开 ${url}`,
    async () => {
      try {
        const s = await page.evaluate<{ href: string; ready: string }>(`({ href: location.href, ready: document.readyState })`);
        return s.href === url && s.ready === "complete";
      } catch {
        return false;
      }
    },
    timeoutMs,
    50,
  );
}

/**
 * 打开一个路由。每个画面用一个新标签页、截完用 closePage 关掉：同一个标签页反复导航时，
 * 离开的页面会进往返缓存（bfcache），它们的 EventSource 一直占着连接，同一主机最多 6 条连接，后面的请求就排队卡住。
 */
export async function openRoute(page: Page, baseUrl: string, route: string): Promise<void> {
  await navigate(page, `${baseUrl}/${route.startsWith("#") ? route : `#${route}`}`);
}

/** 关掉标签页（连同它的连接）。 */
export async function closePage(page: Page): Promise<void> {
  await page.send("Page.close").catch(() => {});
}

export interface Settled {
  hash: string;
  title: string;
  /** 页面上的错误提示（role=alert、.error-box）。 */
  alerts: string[];
  /** 没等到稳定（超时以后照样截图）。 */
  unsettled: boolean;
}

/** 等：字体加载完、有内容、没有"加载中"、连着两次（间隔 250 毫秒）文字和元素数都没变。最多 timeoutMs，超时不抛错。 */
export async function settle(page: Page, timeoutMs = 15_000): Promise<Settled> {
  let last = "";
  let same = 0;
  let snap: Settled = { hash: "", title: "", alerts: [], unsettled: true };
  try {
    await waitUntil(
      "页面稳定",
      async () => {
        const s = await page.evaluate<{ hash: string; title: string; alerts: string[]; ready: boolean; sig: string }>(`(async () => {
          await document.fonts.ready;
          const main = document.querySelector("main") ?? document.body;
          const text = main.innerText;
          const loading = [...document.querySelectorAll("[aria-busy=true], .empty, .loading, p, span, div")].some((e) => {
            const t = (e.textContent ?? "").trim();
            return e.getAttribute("aria-busy") === "true" || (t.startsWith("加载中") && t.length < 12);
          });
          const alerts = [...document.querySelectorAll("[role=alert], .error-box")].map((e) => (e.textContent ?? "").trim()).filter(Boolean).slice(0, 5);
          return {
            hash: location.hash,
            title: ((main.querySelector("h1,h2") ?? document.querySelector("h1,h2"))?.textContent ?? "").trim(),
            alerts,
            ready: text.trim().length > 0 && !loading,
            sig: text.length + ":" + document.querySelectorAll("*").length,
          };
        })()`);
        snap = { hash: s.hash, title: s.title, alerts: s.alerts, unsettled: true };
        if (!s.ready) {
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
    snap.unsettled = false;
  } catch {
    snap.unsettled = true;
  }
  return snap;
}

/** 点一个元素（滚到可见处，用真的鼠标事件，菜单、悬停才出现的按钮也能点）。找不到返回 false。 */
export async function clickSelector(page: Page, selector: string): Promise<boolean> {
  const box = await page.evaluate<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) { el.click(); return { x: -1, y: -1 }; }
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!box) return false;
  if (box.x >= 0) {
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
  }
  return true;
}

/** 鼠标移到 (x, y)，等悬停效果出来（过渡动画按 300 毫秒算）。 */
export async function hover(page: Page, x: number, y: number): Promise<void> {
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await page.evaluate(`new Promise((r) => setTimeout(r, 300))`);
}
