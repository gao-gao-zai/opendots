// SPDX-License-Identifier: GPL-3.0-or-later
// G 块：CSP（m2-spec 8.1、8.2 末尾）。网页和 API 的每个响应都带；构建前的 index.html 在这个 CSP 下能正常加载。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { API_CSP, PAGE_CSP } from "./app.ts";
import { makeHarness } from "./test-helpers.ts";

function directives(csp: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of csp.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) out.set(name, values);
  }
  return out;
}

function webDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "od-web-csp-"));
  writeFileSync(join(dir, "index.html"), '<!doctype html><title>OpenDots</title><script type="module" src="/assets/app.js"></script>');
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");
  return dir;
}

describe("G 块：CSP", () => {
  it("网页的 CSP 包含 m2-spec 8.1 的四条，只放行同源脚本", () => {
    const d = directives(PAGE_CSP);
    expect(d.get("default-src")).toEqual(["'self'"]);
    expect(d.get("script-src")).toEqual(["'self'"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'none'"]);
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    // 不放行内联脚本、eval、别的来源
    expect(PAGE_CSP).not.toContain("unsafe-inline");
    expect(PAGE_CSP).not.toContain("unsafe-eval");
    expect(PAGE_CSP).not.toMatch(/https?:/);
  });

  it("API 的 CSP 什么都不让加载，被直接打开时按沙箱处理", () => {
    const d = directives(API_CSP);
    expect(d.get("default-src")).toEqual(["'none'"]);
    expect(d.has("sandbox")).toBe(true);
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
  });

  it("静态文件、单页路由、配对页带网页的 CSP；API 的成功和出错响应都带 API 的 CSP", async () => {
    const h = await makeHarness({ staticDir: webDir() });
    for (const path of ["/", "/assets/app.js", "/info/inf_1", "/assets/missing.js"]) {
      const res = await h.request("GET", path, { cookie: null });
      expect(res.headers.get("content-security-policy"), path).toBe(PAGE_CSP);
    }
    const pair = await h.request("GET", "/pair?code=wrong", { cookie: null });
    expect(pair.status).toBe(403);
    expect(pair.headers.get("content-security-policy")).toBe(PAGE_CSP);

    const ok = await h.request("GET", "/api/v1/dots");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-security-policy")).toBe(API_CSP);
    for (const [path, init, status] of [
      ["/api/v1/nope", {}, 404],
      ["/api/v1/dots", { cookie: null }, 401],
      ["/api/v1/dots", { host: "evil.example:80" }, 403],
      ["/api/v1/info-tasks/x/pages/0", {}, 400],
    ] as const) {
      const res = await h.request("GET", path, init);
      expect(res.status, path).toBe(status);
      expect(res.headers.get("content-security-policy"), path).toBe(API_CSP);
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
    }
    // 原有的安全头照旧
    expect(ok.headers.get("x-frame-options")).toBe("DENY");
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("网页的 index.html 在这个 CSP 下能加载：没有内联脚本和样式，图标是 img-src 放行的 data:", () => {
    const html = readFileSync(new URL("../../../web/index.html", import.meta.url), "utf8");
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const m of scripts) {
      // 每个 script 都是同源的 src，没有内容
      expect(m[1]).toMatch(/\ssrc="\/[^/]/);
      expect((m[2] ?? "").trim()).toBe("");
    }
    expect(html).not.toMatch(/<style\b/);
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    const img = directives(PAGE_CSP).get("img-src") ?? [];
    for (const m of html.matchAll(/<link\b[^>]*rel="icon"[^>]*href="([^"]+)"/g)) {
      const href = m[1] ?? "";
      if (href.startsWith("data:")) expect(img).toContain("data:");
      else expect(href.startsWith("/")).toBe(true);
    }
  });
});
