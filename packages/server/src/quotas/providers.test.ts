// SPDX-License-Identifier: GPL-3.0-or-later
// Only injected fetch functions and Response streams; no real network requests.
import { describe, expect, it, vi } from "vitest";
import type { ProviderConfig } from "@opendots/contracts";
import { providerAt, providerProbe } from "./providers.ts";

const KEY = "sk-test-only-not-a-real-key";
const failure = "无法读取官方额度信息";
const sig = () => new AbortController().signal;
function config(baseUrl: string | null, provider = "openai"): ProviderConfig {
  return { provider, label: "untrusted label", baseUrl, apiKeySecret: "configured-secret-name" };
}
function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function fake(...responses: (Response | Error)[]) {
  const request = vi.fn<typeof fetch>(async () => {
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    return next;
  });
  return request;
}
function probe(base: string, request: typeof fetch) {
  return providerProbe(config(base), request)!;
}

describe("official provider endpoint selection", () => {
  it.each([
    ["https://api.deepseek.com", "DeepSeek"],
    ["https://api.deepseek.com/", "DeepSeek"],
    ["https://api.deepseek.com/v1", "DeepSeek"],
    ["https://api.deepseek.com/anthropic", "DeepSeek"],
    ["https://api.moonshot.cn/v1/", "Kimi"],
    ["https://api.moonshot.cn/anthropic", "Kimi"],
    ["https://openrouter.ai/api/v1", "OpenRouter"],
    ["https://openrouter.ai/api", "OpenRouter"],
  ])("matches only the complete official base %s", (base, platform) => {
    const request = fake();
    expect(providerProbe(config(base, "arbitrary-custom-provider"), request)?.platform).toBe(platform);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    "https://proxy.example/v1", "http://api.deepseek.com", "https://api.deepseek.com.evil.example",
    "https://api.deepseek.com@evil.example", "https://user:pass@api.deepseek.com",
    "https://api.deepseek.com:443", "https://api.deepseek.com/v1/..", "https://api.deepseek.com//",
    "https://api.deepseek.com/v1?x=1", "https://api.deepseek.com/#fragment", "https://api.deepseek.com/%76%31",
    "https://api.moonshot.ai/v1", "https://api.moonshot.cn/anthropic/extra", "https://api.kimi.com/coding/v1",
    "https://openrouter.ai", "https://openrouter.ai/api/v1/extra", "https://api.siliconflow.cn/v1", "",
  ])("never routes a custom or unverified base to another host: %s", (base) => {
    const request = fake();
    expect(providerProbe(config(base, "deepseek"), request)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("uses only known built-in defaults; never guesses from labels", () => {
    expect(providerProbe(config(null, "deepseek"))?.platform).toBe("DeepSeek");
    expect(providerProbe(config(null, "moonshotai-cn"))?.platform).toBe("Kimi");
    expect(providerProbe(config(null, "openrouter"))?.platform).toBe("OpenRouter");
    expect(providerProbe(config(null, "openai"))).toBeNull();
    expect(providerProbe(config(null, "moonshotai"))).toBeNull();
    expect(providerProbe(config(null, "siliconflow"))).toBeNull();
    expect(providerProbe(config(null, "toString"))).toBeNull();
    expect(providerProbe(config(null, "__proto__"))).toBeNull();
    expect(providerProbe(config(null, "constructor"))).toBeNull();
  });

  it("recognizes exact configured runtime upstreams without a provider name", () => {
    expect(providerAt("https://api.deepseek.com/anthropic/")).toBe("deepseek");
    expect(providerAt("https://api.moonshot.cn/v1")).toBe("moonshotai-cn");
    expect(providerAt("https://api.moonshot.cn/anthropic")).toBe("moonshotai-cn");
    expect(providerAt("https://openrouter.ai/api")).toBe("openrouter");
    expect(providerAt("https://openrouter.ai/api/evil")).toBeNull();
    expect(providerAt("https://api.deepseek.com/anthropic?key=x")).toBeNull();
    expect(providerAt("https://proxy.example/anthropic")).toBeNull();
  });
});

describe("official balances", () => {
  it("reads DeepSeek currency balances without double-counting grant and cash", async () => {
    const request = fake(response({ is_available: true, balance_infos: [
      { currency: "USD", total_balance: "-0.75", granted_balance: "2", topped_up_balance: "3" },
      { currency: "CNY", total_balance: "10.50", granted_balance: "4", topped_up_balance: "6.50" },
    ] }));
    const signal = sig();
    expect(await probe("https://api.deepseek.com/v1", request).read(KEY, signal)).toEqual([
      { label: "账户可用余额", remaining: 10.5, unit: "CNY", resetsAt: null },
      { label: "账户可用余额", remaining: -0.75, unit: "USD", resetsAt: null },
    ]);
    const [url, options] = request.mock.calls[0]!;
    expect(url).toBe("https://api.deepseek.com/user/balance");
    expect(options).toMatchObject({ method: "GET", redirect: "error", credentials: "omit", signal, cache: "no-store" });
    expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(options?.body).toBeUndefined();
  });

  it.each([null, "", " ", "Infinity", "-1-unlimited", true, {}, "NaN"])("keeps invalid amount %j unknown", async (total_balance) => {
    const request = fake(response({ is_available: false, balance_infos: [{ currency: "CNY", total_balance }] }));
    expect(await probe("https://api.deepseek.com", request).read(KEY, sig())).toEqual([
      { label: "账户可用余额", remaining: null, unit: "CNY", resetsAt: null },
    ]);
  });

  it("does not choose an arbitrary duplicate balance", async () => {
    const request = fake(response({ is_available: true, balance_infos: [
      { currency: "CNY", total_balance: "100" }, { currency: "CNY", total_balance: "2" },
    ] }));
    expect((await probe("https://api.deepseek.com", request).read(KEY, sig()))[0]?.remaining).toBeNull();
  });

  it("reads Kimi domestic available balance in CNY and preserves debt", async () => {
    const request = fake(response({ code: 0, status: true, data: { available_balance: -0.5, voucher_balance: 10, cash_balance: -1 } }));
    expect(await probe("https://api.moonshot.cn/v1", request).read(KEY, sig())).toEqual([
      { label: "账户可用余额", remaining: -0.5, unit: "CNY", resetsAt: null },
    ]);
    expect(request.mock.calls[0]?.[0]).toBe("https://api.moonshot.cn/v1/users/me/balance");
  });

  it("rejects an upstream failure envelope even when a balance field exists", async () => {
    const request = fake(response({ code: 400, status: false, message: KEY, data: { available_balance: 500 } }));
    await expect(probe("https://api.moonshot.cn/v1", request).read(KEY, sig())).rejects.toThrow(failure);
  });

  it("keeps an absent Kimi balance unknown rather than adding unrelated fields", async () => {
    const request = fake(response({ code: 0, status: true, data: { voucher_balance: 8, cash_balance: 9 } }));
    expect((await probe("https://api.moonshot.cn/v1", request).read(KEY, sig()))[0]?.remaining).toBeNull();
  });
});

describe("OpenRouter scopes", () => {
  it("separates key cap, enforced budget and account credits using the same key", async () => {
    const request = fake(
      response({ data: { label: KEY, limit: 500, limit_remaining: 40, usage: 1000, limit_reset: "weekly", effective_budget: { remaining_usd: -1.5, resets_at: "2027-01-04T00:00:00Z", scope: KEY } } }),
      response({ data: { total_credits: 100, total_usage: 102 } }),
    );
    expect(await probe("https://openrouter.ai/api/v1", request).read(KEY, sig())).toEqual([
      { label: "当前密钥额度", remaining: 40, unit: "USD", resetsAt: null },
      { label: "有效预算", remaining: -1.5, unit: "USD", resetsAt: "2027-01-04T00:00:00.000Z" },
      { label: "账户余额", remaining: -2, unit: "USD", resetsAt: null },
    ]);
    expect(request.mock.calls.map(([url]) => url)).toEqual(["https://openrouter.ai/api/v1/key", "https://openrouter.ai/api/v1/credits"]);
    for (const [, options] of request.mock.calls) expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("a standard key needs no extra management credential when account credits are forbidden", async () => {
    const request = fake(response({ data: { limit: 10, limit_remaining: 4 } }), response({ error: { message: KEY } }, 403));
    expect(await probe("https://openrouter.ai/api/v1", request).read(KEY, sig())).toEqual([
      { label: "当前密钥额度", remaining: 4, unit: "USD", resetsAt: null },
      { label: "账户余额", remaining: null, unit: "USD", resetsAt: null },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("null is unlimited only for an explicit key cap, not account funds or enforced budget", async () => {
    const request = fake(response({ data: { limit: null, limit_remaining: null, effective_budget: { remaining_usd: 0, resets_at: "not-a-date" } } }), response({}, 403));
    expect(await probe("https://openrouter.ai/api/v1", request).read(KEY, sig())).toEqual([
      { label: "当前密钥额度", remaining: null, unit: "USD", resetsAt: null, unlimited: true },
      { label: "有效预算", remaining: 0, unit: "USD", resetsAt: null },
      { label: "账户余额", remaining: null, unit: "USD", resetsAt: null },
    ]);
  });

  it("does not calculate missing per-key remainder from all-time usage", async () => {
    const request = fake(response({ data: { limit: 10, usage: 2, limit_reset: "daily", budgets: [{}] } }), response({ data: { total_credits: null, total_usage: 5 } }));
    expect(await probe("https://openrouter.ai/api/v1", request).read(KEY, sig())).toEqual([
      { label: "当前密钥额度", remaining: null, unit: "USD", resetsAt: null },
      { label: "有效预算", remaining: null, unit: "USD", resetsAt: null },
      { label: "账户余额", remaining: null, unit: "USD", resetsAt: null },
    ]);
  });

  it("an optional account read cannot erase an already known key cap", async () => {
    const request = fake(response({ data: { limit: 10, limit_remaining: 1 } }), new Error(`upstream leaked ${KEY}`));
    const out = await probe("https://openrouter.ai/api/v1", request).read(KEY, sig());
    expect(out.map((entry) => entry.remaining)).toEqual([1, null]);
    expect(JSON.stringify(out)).not.toContain(KEY);
  });
});

describe("bounded, credential-safe response handling", () => {
  it.each([301, 302, 307, 308, 401, 403, 429, 500])("rejects status %i without parsing/logging upstream messages", async (status) => {
    const request = fake(response({ error: { message: KEY } }, status));
    await expect(probe("https://api.deepseek.com", request).read(KEY, sig())).rejects.toThrow(failure);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[1]?.redirect).toBe("error");
  });

  it("rejects a followed redirect even from an injected fetch implementation", async () => {
    const redirected = response({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "1" }] });
    Object.defineProperty(redirected, "redirected", { value: true });
    Object.defineProperty(redirected, "url", { value: "https://different.example/balance" });
    const request = fake(redirected);
    await expect(probe("https://api.deepseek.com", request).read(KEY, sig())).rejects.toThrow(failure);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects excessive Content-Length before consuming a body", async () => {
    const body = new ReadableStream<Uint8Array>({ pull: () => {} });
    const request = fake(new Response(body, { headers: { "content-length": "65537" } }));
    await expect(probe("https://api.deepseek.com", request).read(KEY, sig())).rejects.toThrow(failure);
  });

  it("bounds actual decoded streaming bytes even without Content-Length", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(32_768)); controller.enqueue(new Uint8Array(32_769)); },
      cancel() { cancelled = true; },
    });
    const request = fake(new Response(body));
    await expect(probe("https://api.deepseek.com", request).read(KEY, sig())).rejects.toThrow(failure);
    expect(cancelled).toBe(true);
  });

  it.each([
    () => new Response(`<html>${KEY}</html>`, { headers: { "content-type": "text/html" } }),
    () => new Response(`invalid json ${KEY}`),
    () => response([KEY]),
    () => response({ error: { message: KEY } }),
    () => new Response(new Uint8Array([0xff, 0xfe])),
  ])("never exposes response text or parse errors", async (make) => {
    const request = fake(make());
    const error: unknown = await probe("https://api.deepseek.com", request).read(KEY, sig()).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(failure);
    expect((error as Error).cause).toBeUndefined();
    expect(String(error)).not.toContain(KEY);
  });

  it("replaces transport errors and request-header failures without their causes", async () => {
    const request = fake(new Error(`network ${KEY}`));
    await expect(probe("https://api.deepseek.com", request).read(KEY, sig())).rejects.toThrow(failure);
    const invalidKey = fake();
    await expect(probe("https://api.deepseek.com", invalidKey).read("key\r\nX-Other: injected", sig())).rejects.toThrow(failure);
    expect(invalidKey).not.toHaveBeenCalled();
  });

  it("does not send an already aborted request or return partial success after abort", async () => {
    const controller = new AbortController();
    controller.abort(new Error(KEY));
    const request = fake();
    await expect(probe("https://api.deepseek.com", request).read(KEY, controller.signal)).rejects.toThrow(failure);
    expect(request).not.toHaveBeenCalled();

    const next = new AbortController();
    const request2 = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/key")) return response({ data: { limit: 10, limit_remaining: 5 } });
      next.abort(new Error(KEY));
      throw new Error(KEY);
    });
    await expect(probe("https://openrouter.ai/api/v1", request2).read(KEY, next.signal)).rejects.toThrow(failure);
  });

  it("abort cancels a stalled response body", async () => {
    const controller = new AbortController();
    let cancel = false;
    let reading!: () => void;
    const began = new Promise<void>((resolve) => { reading = resolve; });
    const body = new ReadableStream<Uint8Array>({ pull() { reading(); }, cancel() { cancel = true; } });
    const request = fake(new Response(body));
    const pending = probe("https://api.deepseek.com", request).read(KEY, controller.signal);
    await began;
    controller.abort();
    await expect(pending).rejects.toThrow(failure);
    expect(cancel).toBe(true);
  });
});
