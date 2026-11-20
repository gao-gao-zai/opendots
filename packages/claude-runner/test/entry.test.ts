// SPDX-License-Identifier: MIT
// runner 的入口（m6-spec 4.2、第 13 节第 3 条；m6-checks F2 第 5 条的回归）：index.ts 会被打进后台服务（server.mjs），
// 打包后它的顶层代码在服务的主模块里跑。以前末尾的 `if (import.meta.main) await import("./main.ts")` 在那里成立，
// runner 的 main 接管了服务的 console、把 stdin 当成 JSON-RPC 读，关掉 stdin 服务就以 0 退出、不收尾。
// 这里直接拿 index.ts 当主模块跑（和打进服务以后一样，import.meta.main 为真），断言什么都不跑；runner 照旧只从 main.ts 起。
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_RUNNER_ENTRY } from "../src/entry.ts";

const SRC = path.dirname(fileURLToPath(new URL("../src/index.ts", import.meta.url)));
const INDEX = path.join(SRC, "index.ts");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** 起一个 node，往 stdin 写一行 ping 再关掉，收齐输出。 */
function runNode(args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, TMPDIR: cwd, LANG: "C.UTF-8" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
    child.stdin.end();
  });
}

function scratch(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "od-runner-entry-")));
  dirs.push(d);
  return d;
}

describe("runner 的入口只有 main.ts", () => {
  it("index.ts 当主模块跑（打进服务以后就是这样）：不接管 stdout、不读 stdin 上的 JSON-RPC、什么都不输出", async () => {
    const r = await runNode([INDEX], scratch());
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
  });

  it("像服务那样 import 它：console.log 照旧进 stdout，stdin 关掉由服务自己收尾", async () => {
    const dir = scratch();
    const main = path.join(dir, "server-like.mjs");
    fs.writeFileSync(
      main,
      [
        `import * as runner from ${JSON.stringify(pathToFileURL(INDEX).href)};`,
        `console.log("服务已启动", typeof runner.RUNNER_PROTOCOL_VERSION);`,
        `process.stdin.resume();`,
        `process.stdin.on("end", () => { console.log("服务收到 EOF，正在关闭"); process.exitCode = 7; });`,
        "",
      ].join("\n"),
    );
    const r = await runNode([main], dir);
    expect(r.stdout).toBe("服务已启动 number\n服务收到 EOF，正在关闭\n");
    expect(r.stdout).not.toContain("jsonrpc");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(7);
  });

  it("main.ts 照旧是独立进程的入口：stdin 上的 JSON-RPC 有回复（不认识的方法回 -32601）", async () => {
    expect(CLAUDE_RUNNER_ENTRY).toBe(path.join(SRC, "main.ts"));
    const r = await runNode([CLAUDE_RUNNER_ENTRY, "--sdk", path.join(scratch(), "no-sdk.mjs")], scratch());
    const lines = r.stdout.split("\n").filter((l) => l.trim() !== "");
    expect(lines.map((l) => JSON.parse(l) as { id: number; error?: { code: number } })).toEqual([expect.objectContaining({ id: 1, error: expect.objectContaining({ code: -32601 }) })]);
  });

  it("源码里只有 main.ts 是入口：别的文件没有 import.meta.main，也没有人 import main.ts、entry.ts", () => {
    const files = fs.readdirSync(SRC).filter((f) => f.endsWith(".ts"));
    expect(files).toContain("main.ts");
    for (const f of files) {
      const text = fs.readFileSync(path.join(SRC, f), "utf8");
      // 注释里提到的不算，只看代码
      const code = text.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      expect(code, f).not.toMatch(/import\.meta\.main/);
      // entry.ts 自己按 import.meta.url 拼出 main.ts 的位置（只给开发、测试用），它不 import main.ts
      if (f !== "entry.ts") expect(code, f).not.toMatch(/["']\.\/main\.ts["']/);
      expect(code, f).not.toMatch(/["']\.\/entry\.ts["']/);
    }
  });
});
