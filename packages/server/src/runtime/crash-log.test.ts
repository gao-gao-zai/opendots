// SPDX-License-Identifier: GPL-3.0-or-later
// 崩溃日志：同步写 crash-<时间>.log，内容脱敏，然后以非零退出码退出。处理器的那几条起真的 node 子进程。
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CRASH_EXIT_CODE, crashFileName, writeCrashLog } from "./crash-log.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "opendots-crash-"));
  dirs.push(d);
  return d;
}

const SECRET = "sk-crash-0123456789";
const MODULE = pathToFileURL(join(import.meta.dirname, "crash-log.ts")).href;

/** 起一个子进程：装上崩溃处理，然后按 how 崩掉。 */
function crashChild(logsDir: string, how: "throw" | "reject"): Promise<{ code: number | null; stderr: string }> {
  const script = join(tempDir(), "crash-child.mjs");
  writeFileSync(
    script,
    `import { installCrashHandlers } from ${JSON.stringify(MODULE)};
const secret = ${JSON.stringify(SECRET)};
installCrashHandlers({ dir: process.argv[2], redact: (t) => t.replaceAll(secret, "‹secret:KEY›"), version: "9.9.9" });
if (process.argv[3] === "throw") setTimeout(() => { throw new Error("炸了 " + secret); }, 0);
else Promise.reject(new Error("没人接 " + secret));
setTimeout(() => {}, 5000);
`,
  );
  const child = spawn(process.execPath, [script, logsDir, how], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  return new Promise((resolve) => child.once("exit", (code) => resolve({ code, stderr })));
}

describe("崩溃日志", () => {
  it("文件名里的时间不带冒号（Windows 上也能建）", () => {
    expect(crashFileName(new Date("2026-11-16T01:02:03.456Z"))).toBe("crash-2026-11-16T01-02-03-456Z.log");
  });

  it("writeCrashLog 写调用栈和原因链，内容脱敏；目录不存在时自动建", () => {
    const dir = join(tempDir(), "logs");
    const err = new Error(`外层 ${SECRET}`, { cause: new Error("内层原因") });
    const file = writeCrashLog(dir, "uncaughtException", err, {
      now: () => new Date("2026-11-16T01:02:03.456Z"),
      redact: (t) => t.replaceAll(SECRET, "‹secret:KEY›"),
      version: "0.1.0",
    });
    expect(file).toBe(join(dir, "crash-2026-11-16T01-02-03-456Z.log"));
    const text = readFileSync(file!, "utf8");
    expect(text).toContain("OpenDots 崩溃（uncaughtException）");
    expect(text).toContain("版本：0.1.0");
    expect(text).toContain(`进程：${process.pid}`);
    expect(text).toContain("外层 ‹secret:KEY›");
    expect(text).toContain("由于：Error: 内层原因");
    expect(text).toContain("crash-log.test.ts");
    expect(text).not.toContain(SECRET);
  });

  it("写不进去时返回 null，不抛错", () => {
    const root = tempDir();
    writeFileSync(join(root, "blocked"), "");
    expect(writeCrashLog(join(root, "blocked"), "unhandledRejection", "x")).toBeNull();
  });

  it.each(["throw", "reject"] as const)("没接住的异常（%s）：写崩溃日志、在终端说明、以非零退出码退出", async (how) => {
    const logs = join(tempDir(), "logs");
    const { code, stderr } = await crashChild(logs, how);
    expect(code).toBe(CRASH_EXIT_CODE);
    const files = readdirSync(logs).filter((n) => n.startsWith("crash-"));
    expect(files).toHaveLength(1);
    const text = readFileSync(join(logs, files[0]!), "utf8");
    expect(text).toContain(how === "throw" ? "OpenDots 崩溃（uncaughtException）" : "OpenDots 崩溃（unhandledRejection）");
    expect(text).toContain(how === "throw" ? "炸了 ‹secret:KEY›" : "没人接 ‹secret:KEY›");
    expect(text).not.toContain(SECRET);
    expect(stderr).toContain(`崩溃日志：${join(logs, files[0]!)}`);
    expect(stderr).not.toContain(SECRET);
  });
});
