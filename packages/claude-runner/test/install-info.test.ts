// SPDX-License-Identifier: MIT
// SDK 和 claude 的定位、版本。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFakeCli } from "./fake-cli.ts";
import { bundledClaude, claudeShimMessage, cliVersion, envValue, findOnPath, findWindowsShim, parseCliVersion, readSdkVersion, resolveClaudeExecutable } from "../src/install-info.ts";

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
    fs.writeFileSync(path.join(bin, process.platform === "win32" ? "claude.exe" : "claude"), "", { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "not-exec"), "", { mode: 0o644 });
    expect(resolveClaudeExecutable(sdk, "/opt/claude", bin)).toBe("/opt/claude");
    expect(resolveClaudeExecutable(sdk, null, `/nonexistent${path.delimiter}${bin}`)).toBe(path.join(bin, process.platform === "win32" ? "claude.exe" : "claude"));
    expect(resolveClaudeExecutable(sdk, null, undefined)).toBeNull();
    expect(findOnPath("not-exec", bin)).toBeNull();
  });

  it("Windows（WIN-06）：分号分隔，只认 .exe；只有 claude.cmd 时 findWindowsShim 找得到它，说明里叫你填 claude.exe 的路径", () => {
    const sdk = layout(null);
    const npm = path.join(dir, "npm");
    const local = path.join(dir, "local-bin");
    fs.mkdirSync(npm);
    fs.mkdirSync(local);
    fs.writeFileSync(path.join(npm, "claude.cmd"), "", { mode: 0o755 });
    fs.writeFileSync(path.join(npm, "claude"), "", { mode: 0o755 });
    expect(findOnPath("claude", `${npm};`, "win32")).toBeNull();
    expect(resolveClaudeExecutable(sdk, null, npm, "win32")).toBeNull();
    expect(findWindowsShim("claude", `;${npm}`, "win32")).toBe(path.join(npm, "claude.cmd"));
    expect(findWindowsShim("claude", npm, "linux")).toBeNull();
    expect(claudeShimMessage(path.join(npm, "claude.cmd"))).toContain("claude.exe 的路径");
    // 原生安装器装的 claude.exe 排在后面也找得到
    fs.writeFileSync(path.join(local, "claude.exe"), "", { mode: 0o755 });
    expect(resolveClaudeExecutable(sdk, null, `${npm};${local}`, "win32")).toBe(path.join(local, "claude.exe"));
    // 别的系统上分号不是分隔符
    expect(findOnPath("claude", `${npm};${local}`, "linux")).toBeNull();
    // POSIX path parsing uses virtual paths, independent of the host drive letter.
    const executable = path.join("/tools", "claude");
    const access = vi.spyOn(fs, "accessSync").mockImplementation((file) => { if (file !== executable) throw new Error("missing"); });
    const stat = vi.spyOn(fs, "statSync").mockReturnValue({ isFile: () => true } as fs.Stats);
    try { expect(findOnPath("claude", "/nonexistent:/tools", "linux")).toBe(executable); }
    finally { access.mockRestore(); stat.mockRestore(); }
  });

  it("envValue：Windows 上变量名不分大小写（先认一模一样的），别的系统上分", () => {
    expect(envValue({ Path: "C:\\bin" }, "PATH", "win32")).toBe("C:\\bin");
    expect(envValue({ Path: "a", PATH: "b" }, "PATH", "win32")).toBe("b");
    expect(envValue({ Path: "C:\\bin" }, "PATH", "linux")).toBeUndefined();
    expect(envValue({}, "PATH", "win32")).toBeUndefined();
  });

  it("cliVersion：Windows 上 Path 也传给 claude --version（拷的时候不分大小写）", async () => {
    const fake = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
    writeFakeCli(fake, true);
    expect(await cliVersion(fake, { Path: "/marker" }, 20_000, "win32")).toBe("2.1.326");
    expect(await cliVersion(fake, { Path: "/marker" }, 20_000, "linux")).toBeNull();
  });
});
