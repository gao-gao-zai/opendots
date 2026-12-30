// SPDX-License-Identifier: GPL-3.0-or-later
import { EventEmitter } from "node:events";
import type { ProbeChild, ProbeSpawn } from "@opendots/adapter-codex";
import { describe, expect, it } from "vitest";
import { readLocalQuota, UnsupportedQuota } from "./cli.ts";
import { antigravityWindows, codexWindows, reportedWindows } from "./windows.ts";

const usage = {
  command: { data: { groups: [{ name: "Gemini Models", buckets: [
    { window: "5h", remaining_fraction: 0.425, reset_time: "2026-06-03T20:00:00Z" },
    { window: "weekly", remaining_count: 0 }, { window: "unknown", remaining_fraction: null },
  ] }] } },
};
function fake(help: string) {
  const calls: string[][] = [];
  const spawn: ProbeSpawn = (_cmd, args) => {
    calls.push(args);
    const stdout = new EventEmitter();
    const child = Object.assign(new EventEmitter(), {
      stdout, stderr: new EventEmitter(), stdin: { write() {}, end() {} },
      kill() { child.emit("exit", null); },
    });
    queueMicrotask(() => {
      stdout.emit("data", args[0] === "--help" ? help : JSON.stringify(usage));
      child.emit("exit", 0);
    });
    return child as ProbeChild;
  };
  return { calls, read: () => readLocalQuota("antigravity", { binary: "agy", env: {}, platform: "linux", sandbox: null, spawn }, new AbortController().signal) };
}

describe("quota-only probes", () => {
  it("checks the standalone command before invoking it and preserves zero", async () => {
    const f = fake("Usage:\n  agy [command]\nCommands:\n  usage  Display quota\n");
    expect(await f.read()).toEqual([
      { label: "Gemini · 5 小时", unit: "percent", remaining: 42.5, resetsAt: "2026-06-03T20:00:00.000Z" },
      { label: "Gemini · 7 天", unit: "requests", remaining: 0, resetsAt: null },
    ]);
    expect(f.calls).toEqual([["--help"], ["usage", "--json"]]);
  });

  it("never falls back to a prompt or a token count on a legacy CLI", async () => {
    const f = fake("Usage: agy [prompt]\n  -p  print usage details");
    await expect(f.read()).rejects.toBeInstanceOf(UnsupportedQuota);
    expect(f.calls).toEqual([["--help"]]);
    expect(antigravityWindows({ usage: { used: 100, size: 1000 } })).toEqual([]);
  });

  it("returns both Codex windows, distinct groups and credits without copying account fields", () => {
    const bucket = { primary: { usedPercent: 21, windowDurationMins: 300 }, secondary: { usedPercent: 100, windowDurationMins: 10080 } };
    const rows = codexWindows({ accountId: "private", rateLimits: bucket,
      rateLimitsByLimitId: { codex: bucket, private: { credits: { balance: "12.3" } } } });
    expect(rows.map(r => r.remaining)).toEqual([79, 0, 12.3]);
    expect(rows.map(r => r.label)).toEqual(["codex · 5 小时", "codex · 7 天", "额度组 2 · 点数"]);
    expect(codexWindows({ rateLimits: { credits: { unlimited: true } } })[0]).toMatchObject({ unlimited: true, remaining: null });
    expect(codexWindows({ rateLimits: { credits: { balance: "" } } })).toEqual([]);
  });

  it("keeps distinct recent Claude windows and drops stale observations and bare limit errors", () => {
    const at = "2026-01-01T00:00:00Z";
    const sample = { usedPercent: 60, resetsAt: null, at };
    const raw = { windows: [
      { at, utilization: 0.6, rateLimitType: "five_hour" }, { at, utilization: 0.14, rateLimitType: "seven_day" },
      { at: "2025-10-01T00:00:00Z", utilization: 0.4, rateLimitType: "seven_day_opus" },
    ] };
    expect(reportedWindows("claude", { ...sample, raw }, Date.parse(at)).map(w => w.remaining)).toEqual([40, 86]);
    const latest = "2026-01-01T00:19:00Z";
    const mixed = { windows: [...raw.windows, { at: latest, utilization: 0.25, rateLimitType: "five_hour" }] };
    expect(reportedWindows("claude", { ...sample, at: latest, raw: mixed }, Date.parse(at) + 30 * 60_000).map(w => w.remaining)).toEqual([75]);
    expect(reportedWindows("claude", { ...sample, raw: { message: "rate limited" } }, Date.parse(at))).toEqual([]);
  });
});
