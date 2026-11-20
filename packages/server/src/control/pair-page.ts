// SPDX-License-Identifier: GPL-3.0-or-later
// 核对式配对的页面（m6-spec 5.6）：控制模式下 GET /pair（不带 code）由服务自己给，不靠网页的构建产物（还没构建网页时也能配对）。
// CSP 不让内联脚本和样式（http/app.ts 的 PAGE_CSP），所以脚本、样式分别是 /pair/pair.js、/pair/pair.css。
//
// 页面做的事：
// 1. 一打开就 POST /pair/requests 申请（同源的 fetch 带 Origin）；拿到申请编号和 6 位数字，显示成"482 913"；
//    等待凭证在响应的 HttpOnly Cookie 里，脚本看不到。
// 2. 每秒 GET /pair/requests/:id 问结果（Cookie 自动带上）；通过了服务同时发会话 Cookie，页面跳到首页。
// 3. 你点了"不是"、2 分钟没核对、作废了、找不到这次申请：说明原因，给"重新申请"按钮。
// 4. 刷新页面不重新申请（那会被当成同一个窗口里的第二个申请，两个都作废）：申请编号和 6 位数字记在这个标签页的 sessionStorage 里，
//    刷新以后接着问；结束（通过、作废）就删掉。服务正在启动、维护（503）时过一会儿再试。

export const PAIR_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>配对这个浏览器 · OpenDots</title>
<link rel="stylesheet" href="/pair/pair.css">
</head>
<body>
<main>
<h1>配对这个浏览器</h1>
<p id="status" role="status">正在申请……</p>
<p id="code" class="code" hidden></p>
<p id="hint" class="hint" hidden>任务栏的 OpenDots 会弹出一个核对窗口：确认上面的 6 位数字和这里的一样，再点"是我"。数字对不上就点"不是"。</p>
<p><button id="retry" type="button" hidden>重新申请</button></p>
<p class="foot">配对以后，这个浏览器 30 天内不用再配对。在别的电脑上看到这个页面，不要点"是我"。</p>
</main>
<script src="/pair/pair.js"></script>
</body>
</html>
`;

export const PAIR_PAGE_CSS = `:root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
body { margin: 0; display: flex; justify-content: center; }
main { max-width: 34rem; padding: 3rem 1.5rem; line-height: 1.6; }
h1 { font-size: 1.4rem; margin: 0 0 1rem; }
.code { font-size: 2.6rem; font-weight: 600; letter-spacing: 0.15em; font-variant-numeric: tabular-nums; margin: 1rem 0; }
.hint { color: GrayText; }
.foot { margin-top: 2rem; font-size: 0.85rem; color: GrayText; }
button { font: inherit; padding: 0.4rem 1.2rem; cursor: pointer; }
`;

export const PAIR_PAGE_JS = `"use strict";
(function () {
  var KEY = "opendots.pairRequest";
  var POLL_MS = 1000;
  var RETRY_MS = 2000;
  var statusEl = document.getElementById("status");
  var codeEl = document.getElementById("code");
  var hintEl = document.getElementById("hint");
  var retryEl = document.getElementById("retry");
  var timer = null;
  var current = null;

  function say(text) { statusEl.textContent = text; }
  function showCode(code) {
    if (code) {
      codeEl.textContent = code.slice(0, 3) + " " + code.slice(3);
      codeEl.hidden = false;
      hintEl.hidden = false;
    } else {
      codeEl.textContent = "";
      codeEl.hidden = true;
      hintEl.hidden = true;
    }
  }
  function remember(r) {
    try { if (r) sessionStorage.setItem(KEY, JSON.stringify(r)); else sessionStorage.removeItem(KEY); } catch (e) {}
  }
  function recall() {
    try {
      var r = JSON.parse(sessionStorage.getItem(KEY) || "null");
      if (r && typeof r.requestId === "string" && /^\\d{6}$/.test(r.code) && Date.parse(r.expiresAt) > Date.now()) return r;
    } catch (e) {}
    remember(null);
    return null;
  }
  function later(fn, ms) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(fn, ms);
  }
  function stop(text) {
    if (timer) clearTimeout(timer);
    timer = null;
    current = null;
    remember(null);
    showCode(null);
    say(text);
    retryEl.hidden = false;
  }
  function errorText(res, body, fallback) {
    var msg = body && body.error && typeof body.error.message === "string" ? body.error.message : "";
    return msg || fallback + "（HTTP " + res.status + "）";
  }
  function readJson(res) {
    return res.json().then(function (b) { return b; }, function () { return null; });
  }

  function request() {
    retryEl.hidden = true;
    showCode(null);
    say("正在申请……");
    fetch("/pair/requests", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: "{}" })
      .then(function (res) {
        return readJson(res).then(function (body) {
          if (res.status === 503) { say("OpenDots 正在启动或维护，稍后自动再试……"); later(request, RETRY_MS); return; }
          if (!res.ok || !body || typeof body.requestId !== "string") { stop(errorText(res, body, "申请没有成功")); return; }
          current = { requestId: body.requestId, code: body.code, expiresAt: body.expiresAt };
          remember(current);
          showCode(current.code);
          say("等你在任务栏的 OpenDots 里核对……");
          later(poll, POLL_MS);
        });
      }, function () {
        say("连不上 OpenDots，稍后自动再试……");
        later(request, RETRY_MS);
      });
  }

  function poll() {
    if (!current) return;
    fetch("/pair/requests/" + encodeURIComponent(current.requestId), { credentials: "same-origin", cache: "no-store" })
      .then(function (res) {
        return readJson(res).then(function (body) {
          if (res.status === 503) { later(poll, RETRY_MS); return; }
          if (res.status === 404) { stop("找不到这次申请：可能 OpenDots 重启过，或者已经用过了。请重新申请。"); return; }
          if (!res.ok || !body) { stop(errorText(res, body, "问不到结果")); return; }
          switch (body.status) {
            case "pending": later(poll, POLL_MS); return;
            case "approved":
              remember(null);
              showCode(null);
              say("配对好了，正在打开 OpenDots……");
              location.replace("/");
              return;
            case "rejected": stop("你在核对窗口里点了'不是'，这次申请作废了。"); return;
            case "expired": stop("2 分钟内没有核对，这次申请作废了。"); return;
            case "cancelled": stop("这次申请作废了：又开了一个配对窗口，或者同时来了两个配对申请（不是你开的话，可能有程序在冒充）。"); return;
            default: stop("问到了看不懂的结果，请重新申请。");
          }
        });
      }, function () {
        later(poll, RETRY_MS);
      });
  }

  retryEl.addEventListener("click", request);
  current = recall();
  if (current) {
    showCode(current.code);
    say("等你在任务栏的 OpenDots 里核对……");
    poll();
  } else {
    request();
  }
})();
`;
