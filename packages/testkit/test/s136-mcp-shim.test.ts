// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 136（m5-spec 12.4、5.9、5.10 第 3 点）：小程序 opendots-mcp 真的起进程，连真的平台。
// - pair：用配对码领取，写出 <配置目录>/clients/<tokenId>.json（目录 0700、文件 0600），打印下一步的命令，不打印令牌；
// - 桥接：stdin 一行一条 JSON-RPC，转发到 /mcp，响应一行一条写回 stdout；通知没有输出；
// - 平台没起来：对每个请求回 JSON-RPC 错误「OpenDots 没有在运行」，不退出；令牌被吊销：回错误、退出码 1；
// - TMPDIR 在平台数据目录的私有临时目录下：拒绝启动（退出码 2），不发任何请求。
// 配置目录、HOME 都指到临时目录，不碰真的 ~/.config。Codex Agent 线程配置那几条归 A 块的场景。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { Scenario, testHostEnv } from "../src/index.ts";
import { activeToken, browser, createToken } from "./m5-d-token-helpers.ts";

// 开发时小程序的入口是只做入口的 mcp-shim-main.ts（m6-checks F13：mcp-shim.ts 只当库用，直接跑什么都不做）
const SHIM = realpathSync(fileURLToPath(new URL("../../server/src/cli/mcp-shim-main.ts", import.meta.url)));

let s: Scenario | null = null;
const scratch: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  await s?.close();
  s = null;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempRoot(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "opendots-s136-")));
  scratch.push(d);
  return d;
}

/** 小程序进程的环境：HOME、XDG_CONFIG_HOME 都在临时目录里。 */
function shimEnv(root: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...testHostEnv(join(root, "home"), tmpdir()), APPDATA: join(root, "config"), XDG_CONFIG_HOME: join(root, "config"), ...extra };
}

function tokenDir(root: string): string {
  return process.platform === "darwin"
    ? join(root, "home", "Library", "Application Support", "OpenDots", "clients")
    : join(root, "config", process.platform === "win32" ? "OpenDots" : "opendots", "clients");
}

/** 起一个小程序进程。lines() 是 stdout 里已经收到的完整行。 */
class Shim {
  readonly proc: ChildProcess;
  stdout = "";
  stderr = "";
  readonly exited: Promise<number>;
  private waiters: (() => void)[] = [];

  constructor(args: string[], env: Record<string, string>) {
    this.proc = spawn(process.execPath, [SHIM, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    children.push(this.proc);
    this.proc.stdout!.setEncoding("utf8");
    this.proc.stderr!.setEncoding("utf8");
    this.proc.stdout!.on("data", (c: string) => {
      this.stdout += c;
      for (const w of this.waiters.splice(0)) w();
    });
    this.proc.stderr!.on("data", (c: string) => (this.stderr += c));
    this.exited = new Promise((resolve) => this.proc.on("close", (code) => resolve(code ?? -1)));
  }

  lines(): any[] {
    return this.stdout
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as unknown);
  }

  send(msg: unknown): void {
    this.proc.stdin!.write(`${typeof msg === "string" ? msg : JSON.stringify(msg)}\n`);
  }

  end(): void {
    this.proc.stdin!.end();
  }

  /** 等 stdout 里收到 n 行（最多 10 秒）。 */
  async untilLines(n: number): Promise<any[]> {
    const deadline = Date.now() + 10_000;
    while (this.lines().length < n) {
      if (Date.now() > deadline) throw new Error(`小程序只输出了 ${this.lines().length} 行：\n${this.stdout}\nstderr：${this.stderr}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 200);
      });
    }
    return this.lines();
  }
}

/** 一个现在没人听的本机端口。 */
async function closedPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

async function pairShim(sc: Scenario, root: string, code: string): Promise<{ shim: Shim; code: number }> {
  const shim = new Shim(["pair", code, "--url", `http://127.0.0.1:${sc.app.http!.port}`], shimEnv(root));
  shim.end();
  return { shim, code: await shim.exited };
}

test("场景 136：pair 写出 0600 的令牌文件、打印下一步的命令；桥接转发；status", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const root = tempRoot();
  const t = await createToken(web, "operate", "终端Claude");

  const paired = await pairShim(sc, root, t.pairingCode);
  expect(paired.code, paired.shim.stderr).toBe(0);
  expect(sc.get("apiTokens", t.tokenId).status).toBe("active");
  const dir = tokenDir(root);
  const file = join(dir, `${t.tokenId}.json`);
  const saved = JSON.parse(readFileSync(file, "utf8")) as { version: number; url: string; tokenId: string; token: string };
  expect(saved).toMatchObject({ version: 1, url: `http://127.0.0.1:${sc.app.http!.port}`, tokenId: t.tokenId });
  expect(saved.token).toMatch(/^odt_/);
  // POSIX permission bits are not represented by Windows stat; content and
  // bridge/authentication assertions below still run on both platforms.
  if (process.platform !== "win32") {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  }
  // 打印下一步的命令（Claude Code、Codex 都有），不打印令牌
  expect(paired.shim.stdout).toContain("claude mcp add --scope user opendots --");
  expect(paired.shim.stdout).toContain("codex mcp add opendots --");
  expect(paired.shim.stdout).toContain(`--token-file "${file}"`);
  expect(paired.shim.stdout + paired.shim.stderr).not.toContain(saved.token);

  // 桥接：initialize、通知、tools/list、tools/call
  const bridge = new Shim(["--token-file", file], shimEnv(root));
  bridge.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "s136", version: "1" } } });
  await bridge.untilLines(1);
  bridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  bridge.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "opendots_overview", arguments: {} } });
  bridge.send("{不是 JSON");
  const out = await bridge.untilLines(4);
  bridge.end();
  expect(await bridge.exited).toBe(0);
  const byId = new Map(out.map((m) => [m.id, m]));
  expect(byId.get(1).result.serverInfo.name).toBe("opendots");
  expect((byId.get(2).result.tools as { name: string }[]).map((x) => x.name)).toContain("opendots_dot_send");
  expect(byId.get(3).result.content[0].text).toContain(sc.dotId);
  expect(byId.get(null).error.code).toBe(-32700);
  // 通知没有输出：4 行就是 3 个请求加 1 个解析错误
  expect(bridge.lines()).toHaveLength(4);
  expect(bridge.stderr).not.toContain(saved.token);

  // status
  const st = new Shim(["status", "--token-file", file], shimEnv(root));
  st.end();
  expect(await st.exited).toBe(0);
  expect(st.stdout).toContain("令牌「终端Claude」，档位 operate");
});

test("场景 136：平台没起来时对每个请求回错误、不退出；令牌被吊销后回错误、退出码 1", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const root = tempRoot();
  const t = await createToken(web, "read", "脚本");
  expect((await pairShim(sc, root, t.pairingCode)).code).toBe(0);
  const file = join(tokenDir(root), `${t.tokenId}.json`);
  const saved = JSON.parse(readFileSync(file, "utf8")) as { token: string };

  // 换一份指向没人听的端口的令牌文件
  const port = await closedPort();
  const offline = join(root, "offline.json");
  writeFileSync(offline, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), url: `http://127.0.0.1:${port}` }), { mode: 0o600 });
  const down = new Shim(["--token-file", offline], shimEnv(root));
  down.send({ jsonrpc: "2.0", id: "a", method: "tools/list" });
  const first = await down.untilLines(1);
  expect(first[0]).toMatchObject({ id: "a", error: { message: "OpenDots 没有在运行" } });
  expect(down.proc.exitCode).toBeNull();
  down.send({ jsonrpc: "2.0", id: "b", method: "tools/list" });
  const second = await down.untilLines(2);
  expect(second[1]).toMatchObject({ id: "b", error: { message: "OpenDots 没有在运行" } });
  down.end();
  expect(await down.exited).toBe(0);

  // 吊销以后：回错误，stderr 写「令牌已失效」，退出码 1；令牌不出现在输出里
  expect((await web.command("POST", `/api-tokens/${t.tokenId}/revoke`)).status).toBe(200);
  const dead = new Shim(["--token-file", file], shimEnv(root));
  dead.send({ jsonrpc: "2.0", id: 9, method: "tools/list" });
  expect(await dead.exited).toBe(1);
  expect(dead.lines()[0]).toMatchObject({ id: 9, error: { message: "令牌已失效（吊销或过期），请在网页上重新建" } });
  expect(dead.stderr).toContain("令牌已失效");
  expect(dead.stdout + dead.stderr).not.toContain(saved.token);
});

test("场景 136：TMPDIR 在平台的私有临时目录下：拒绝启动（退出码 2），不发请求", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const web = await browser(sc);
  const root = tempRoot();
  const t = await createToken(web, "admin", "被 Agent 偷用");
  const agentTmp = join(sc.dataDir, "tmp", "agents", "agt_fake");
  mkdirSync(agentTmp, { recursive: true });
  for (const env of [
    // Agent 的环境里有 OPENDOTS_DATA_DIR 时按它认；没有时往上找到 tmp，上一层有 opendots.db 就认
    shimEnv(root, { TMPDIR: agentTmp, OPENDOTS_DATA_DIR: sc.dataDir }),
    shimEnv(root, { TMPDIR: agentTmp }),
  ]) {
    const shim = new Shim(["pair", t.pairingCode, "--url", `http://127.0.0.1:${sc.app.http!.port}`], env);
    shim.end();
    expect(await shim.exited).toBe(2);
    expect(shim.stderr).toContain("opendots-mcp 拒绝启动");
  }
  // 配对码没被用掉，令牌还是 pending；之后在正常的环境里照样能领
  expect(sc.get("apiTokens", t.tokenId).status).toBe("pending");
  const other = await activeToken(web, sc, "read", "对照");
  expect(other.token).toMatch(/^odt_/);
  expect((await pairShim(sc, root, t.pairingCode)).code).toBe(0);
});
