// SPDX-License-Identifier: GPL-3.0-or-later
// 首次绘制前套上手动选的主题（localStorage 的 opendots-theme：system、light、dark），免得先闪一下系统主题。
// 网页的 CSP 不允许内联脚本，所以放成同源的普通脚本，index.html 在 <head> 里同步加载。之后的切换由 src/lib/theme.ts 管。
(() => {
  try {
    const t = window.localStorage.getItem("opendots-theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch {
    // 隐私模式下读不了，跟随系统
  }
})();

// 在模块入口之前监听。入口或其静态依赖 404 时，应用内的错误边界还没挂载。
window.addEventListener("error", (event) => {
  if (!(event.target instanceof HTMLScriptElement) || event.target.type !== "module") return;
  const startup = document.getElementById("startup");
  if (!startup) return;
  startup.setAttribute("role", "alert");
  startup.querySelector("h1").textContent = "OpenDots 网页加载失败";
}, true);
document.addEventListener("DOMContentLoaded", () => {
  document.querySelector("#startup a")?.addEventListener("click", (event) => {
    event.preventDefault();
    window.location.reload(); // 保留原来的路由和查询参数。
  });
});
