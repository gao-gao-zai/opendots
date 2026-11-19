// SPDX-License-Identifier: GPL-3.0-or-later
// V16（Claude 一半，m5-spec 17.1、5.8、5.9）：`claude mcp add` 的写法（`--` 后面带参数、`--scope user`），
// 在临时 HOME 里加一条，看生成的配置写在哪、长什么样。不跑 `claude mcp list`（它会启动服务做健康检查）。
// 默认的 MCP 工具超时是读 CLI 代码得到的，见 docs/spikes/m5-checks.md。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BASE_PATH, bundledCli, makeRun, NO_TRAFFIC_ENV, runCheck, type Json } from "./harness.ts";

function claude(args: string[], env: Record<string, string>): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(bundledCli()!, args, { env, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string };
    return { code: x.status ?? -1, stdout: String(x.stdout ?? ""), stderr: String(x.stderr ?? "") };
  }
}

function listFiles(dir: string): string[] {
  return fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).map(String).filter((f) => fs.statSync(path.join(dir, f)).isFile()) : [];
}

await runCheck("v16-mcp-add", async () => {
  const out: Json = {};
  const shimArgs = ["--", "/opt/opendots/node dir/node", "/opt/opendots/opendots-mcp.mjs", "--token-file", "/home/u/.config/opendots/clients/tok_1.json"];
  for (const variant of ["CLAUDE_CONFIG_DIR", "HOME only"] as const) {
    const run = makeRun(`v16-${variant === "HOME only" ? "home" : "configdir"}`);
    const env: Record<string, string> = { PATH: BASE_PATH, HOME: run.home, LANG: "C.UTF-8", TMPDIR: run.tmp, ...NO_TRAFFIC_ENV };
    if (variant === "CLAUDE_CONFIG_DIR") env.CLAUDE_CONFIG_DIR = run.config;
    const add = claude(["mcp", "add", "--scope", "user", "opendots", ...shimArgs], env);
    const again = claude(["mcp", "add", "--scope", "user", "opendots", ...shimArgs], env);
    const files = [...listFiles(run.home).map((f) => path.join(run.home, f)), ...(variant === "CLAUDE_CONFIG_DIR" ? listFiles(run.config).map((f) => path.join(run.config, f)) : [])];
    const withServer = files.filter((f) => f.endsWith(".json") && fs.readFileSync(f, "utf8").includes("opendots-mcp.mjs"));
    out[variant] = {
      add: { code: add.code, stdout: add.stdout.trim(), stderr: add.stderr.trim().slice(0, 300) },
      addAgain: { code: again.code, stdout: again.stdout.trim().slice(0, 300), stderr: again.stderr.trim().slice(0, 300) },
      filesWritten: files.map((f) => f.replace(run.dir, "<run>")),
      configFile: withServer.map((f) => f.replace(run.dir, "<run>")),
      entry: withServer[0] ? (JSON.parse(fs.readFileSync(withServer[0], "utf8")) as Json).mcpServers : null,
    };
  }
  // -s 简写、-e 环境变量、http 传输带请求头的写法（对照用）
  {
    const run = makeRun("v16-variants");
    const env: Record<string, string> = { PATH: BASE_PATH, HOME: run.home, LANG: "C.UTF-8", TMPDIR: run.tmp, CLAUDE_CONFIG_DIR: run.config, ...NO_TRAFFIC_ENV };
    const short = claude(["mcp", "add", "-s", "user", "-e", "FOO=bar", "opendots2", "--", "/usr/bin/node", "/x.mjs", "--token-file", "/t.json"], env);
    const http = claude(["mcp", "add", "--scope", "user", "--transport", "http", "opendots_http", "http://127.0.0.1:7788/mcp", "--header", "Authorization: Bearer odt_example"], env);
    const help = claude(["mcp", "add", "--help"], env);
    const cfg = path.join(run.config, ".claude.json");
    out.variants = {
      short: { code: short.code, stdout: short.stdout.trim() },
      http: { code: http.code, stdout: http.stdout.trim() },
      entries: fs.existsSync(cfg) ? (JSON.parse(fs.readFileSync(cfg, "utf8")) as Json).mcpServers : null,
      helpHead: help.stdout.split("\n").slice(0, 40).join("\n"),
    };
  }
  return out;
});
