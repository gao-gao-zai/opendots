// SPDX-License-Identifier: MIT
// SDK 和 claude 的定位、版本。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundledClaude, findOnPath, parseCliVersion, readSdkVersion, resolveClaudeExecutable } from "../src/install-info.ts";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-install-info-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function layout(variant: string | null): string {
  const pkg = path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.326" }));
  fs.writeFileSync(path.join(pkg, "sdk.mjs"), "");
  if (variant) {
    const v = path.join(dir, "node_modules", "@anthropic-ai", variant);
    fs.mkdirSync(v, { recursive: true });
    fs.writeFileSync(path.join(v, "package.json"), JSON.stringify({ name: `@anthropic-ai/${variant}` }));
    fs.writeFileSync(path.join(v, "claude"), "", { mode: 0o755 });
  }
  return path.join(pkg, "sdk.mjs");
}

describe("install-info", () => {
  it("parseCliVersion", () => {
    expect(parseCliVersion("2.1.326 (Claude Code)\n")).toBe("2.1.326");
    expect(parseCliVersion("claude 2.2.0-beta.1")).toBe("2.2.0-beta.1");
    expect(parseCliVersion("garbage")).toBeNull();
  });

  it("readSdkVersion 往上找 SDK 自己的 package.json", () => {
    const sdk = layout(null);
    expect(readSdkVersion(sdk)).toBe("0.3.326");
    // 子目录里的入口也找得到；别的包的 package.json 不算。
    fs.writeFileSync(path.join(path.dirname(sdk), "dist", "package.json"), JSON.stringify({ type: "module" }));
    expect(readSdkVersion(path.join(path.dirname(sdk), "dist", "x.mjs"))).toBe("0.3.326");
    expect(readSdkVersion(path.join(dir, "nothing.mjs"))).toBeNull();
  });

  it("bundledClaude：linux 先找 glibc 版，再找 musl 版", () => {
    const sdk = layout("claude-agent-sdk-linux-arm64-musl");
    expect(bundledClaude(sdk, "linux", "arm64")).toBe(fs.realpathSync(path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk-linux-arm64-musl", "claude")));
    expect(bundledClaude(sdk, "linux", "x64")).toBeNull();
    expect(bundledClaude(sdk, "darwin", "arm64")).toBeNull();
  });

  it("resolveClaudeExecutable：条目指定的 → SDK 自带的 → PATH", () => {
    const sdk = layout(null);
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude"), "", { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "not-exec"), "", { mode: 0o644 });
    expect(resolveClaudeExecutable(sdk, "/opt/claude", bin)).toBe("/opt/claude");
    expect(resolveClaudeExecutable(sdk, null, `/nonexistent${path.delimiter}${bin}`)).toBe(path.join(bin, "claude"));
    expect(resolveClaudeExecutable(sdk, null, undefined)).toBeNull();
    expect(findOnPath("not-exec", bin)).toBeNull();
  });
});
