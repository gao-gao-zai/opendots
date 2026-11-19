// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库的网页接口走 createOpenDots 起的真服务（只监听 127.0.0.1，不联网，不起 Codex，进程隔离用进程组）：
// 默认 → 口令 → 重启锁定 → 命令 423 → 口令错 403 → 解锁 → 第 6 步做完、关口打开 → 改口令 → 轮换 → 切回默认；
// 忘了口令的重置；口令不出现在日志、数据目录的任何文件里。
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "./app.ts";
import { createProcessManager } from "./process/index.ts";
import { readKeyFile } from "./secrets/key-file.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "./secrets/testing.ts";

const PASS = "orange kites over the harbour wall";
const PASS2 = "violet lanterns along the canal path";
const WRONG = "definitely-not-the-passphrase-9c1e";

const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Env {
  root: string;
  dataDir: string;
  keyFile: string;
  logs: string[];
}

function env(): Env {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-vault-http-")));
  dirs.push(root);
  return { root, dataDir: join(root, "data"), keyFile: join(root, "keys", "master.key"), logs: [] };
}

function make(e: Env): OpenDots {
  const log = (level: string) => (m: string, d?: unknown) => e.logs.push(`${level} ${m} ${d === undefined ? "" : JSON.stringify(d)}`);
  const a = createOpenDots({
    dataDir: e.dataDir,
    masterKeyFile: e.keyFile,
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(e.root, "home"), USERPROFILE: join(e.root, "home") },
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    vault: { kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS } },
  });
  apps.push(a);
  return a;
}

async function stop(a: OpenDots): Promise<void> {
  await a.stop();
  apps.splice(apps.indexOf(a), 1);
}

interface Reply {
  status: number;
  body: string;
  json: Record<string, unknown>;
}

function call(a: OpenDots, cookie: string, method: string, path: string, body?: unknown): Promise<Reply> {
  const port = a.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, Cookie: cookie };
  if (method !== "GET") headers.Origin = `http://127.0.0.1:${port}`;
  const data = body === undefined ? undefined : JSON.stringify(body);
  if (data !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: `/api/v1${path}`, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => {
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(text) as Record<string, unknown>;
        } catch {
          // 不是 JSON（不该出现）
        }
        resolve({ status: res.statusCode ?? 0, body: text, json });
      });
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function pair(a: OpenDots): Promise<string> {
  const link = new URL(a.pairing!.issue());
  const port = a.http!.port;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: "GET", path: link.pathname + link.search, headers: { Host: `127.0.0.1:${port}` }, agent: false }, (res) => {
      res.resume();
      const set = res.headers["set-cookie"];
      if (res.statusCode !== 302 || !set) reject(new Error(`配对失败：${res.statusCode}`));
      else resolve(String(set[0]).split(";")[0]!);
    });
    req.on("error", reject);
    req.end();
  });
}

async function put(a: OpenDots, name: string, value: string): Promise<void> {
  const out = await a.run("user", { type: "secret.put", payload: { name, ...a.vault.encrypt(value) } });
  if (out.status !== "accepted") throw new Error(out.message);
}

/** 数据目录和主密钥目录下所有文件的内容（含 SQLite 的 WAL）。 */
function allBytes(root: string): Buffer {
  const out: Buffer[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(readFileSync(p));
    }
  };
  walk(root);
  return Buffer.concat(out);
}

describe("密钥库的网页接口（真服务）", () => {
  it("默认 → 口令 → 重启锁定 → 解锁 → 改口令 → 轮换 → 切回默认；口令不进日志和数据目录", async () => {
    const e = env();
    const a = make(e);
    await a.start();
    await put(a, "OPENAI_KEY", "sk-http-vault-aaaa");
    const c1 = await pair(a);
    expect((await call(a, c1, "GET", "/vault")).json).toMatchObject({ mode: "default", state: "unlocked", secretCount: 1, argon2Supported: true });
    // 没勾"知道旧密文清不掉"不行
    expect((await call(a, c1, "POST", "/vault/passphrase", { passphrase: PASS })).status).toBe(400);
    const en = await call(a, c1, "POST", "/vault/passphrase", { passphrase: PASS, acknowledgeLoss: true });
    expect(en.status).toBe(200);
    expect(en.json).toMatchObject({ secrets: 1, vault: { mode: "passphrase", state: "unlocked", notReplaced: ["OPENAI_KEY"] } });
    expect(readKeyFile(e.keyFile, TEST_KDF_LIMITS)!.kind).toBe("passphrase");
    await stop(a);

    const b = make(e);
    await b.start();
    expect(b.gate()).toBe("locked");
    const c2 = await pair(b);
    expect((await call(b, c2, "GET", "/vault")).json).toMatchObject({ mode: "passphrase", state: "locked", secretCount: 1 });
    expect((await call(b, c2, "GET", "/system")).json).toMatchObject({ gate: "locked", vault: { mode: "passphrase", state: "locked" } });
    // 锁定时：命令 423，切换 423
    expect((await call(b, c2, "PATCH", "/settings", {})).status).toBe(423);
    expect((await call(b, c2, "POST", "/vault/rotate", { current: PASS })).status).toBe(423);
    // 口令错 403，带已错次数
    const wrong = await call(b, c2, "POST", "/vault/unlock", { passphrase: WRONG });
    expect(wrong.status).toBe(403);
    expect(wrong.json).toMatchObject({ error: { code: "wrong_passphrase", details: { failedAttempts: 1, retryAfterMs: 0 } } });
    expect(wrong.body).not.toContain(WRONG);
    const ok = await call(b, c2, "POST", "/vault/unlock", { passphrase: PASS });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ failedAttempts: 1, vault: { state: "unlocked" } });
    await b.whenOpen();
    expect((await call(b, c2, "GET", "/system")).json).toMatchObject({ gate: "open", vault: { mode: "passphrase", state: "unlocked" } });
    expect(b.vault.reveal("OPENAI_KEY")).toBe("sk-http-vault-aaaa");
    // 解锁时提交了 vault.unlocked（错过 1 次）
    expect(b.store.find("notifications", { kind: "vault_unlock_failures" })).toHaveLength(0);
    // 已经解锁再解锁 409
    expect((await call(b, c2, "POST", "/vault/unlock", { passphrase: PASS })).status).toBe(409);

    // 改口令：现在的口令错 403；对了换上新口令
    expect((await call(b, c2, "PUT", "/vault/passphrase", { current: WRONG, next: PASS2 })).status).toBe(403);
    const ch = await call(b, c2, "PUT", "/vault/passphrase", { current: PASS, next: PASS2 });
    expect(ch.status).toBe(200);
    // 口令模式下轮换要现在的口令
    expect((await call(b, c2, "POST", "/vault/rotate", {})).status).toBe(400);
    const rot = await call(b, c2, "POST", "/vault/rotate", { current: PASS2 });
    expect(rot.status).toBe(200);
    expect(rot.json).toMatchObject({ secrets: 1, vault: { mode: "passphrase", state: "unlocked" } });
    expect(b.vault.reveal("OPENAI_KEY")).toBe("sk-http-vault-aaaa");
    // 切回默认
    const dis = await call(b, c2, "POST", "/vault/passphrase/disable", { current: PASS2 });
    expect(dis.status).toBe(200);
    expect(dis.json).toMatchObject({ vault: { mode: "default", state: "unlocked" } });
    expect(readKeyFile(e.keyFile)!.kind).toBe("raw");
    await stop(b);

    // 重启：默认模式，不锁定，密钥还在
    const c = make(e);
    await c.start();
    expect(c.gate()).toBe("open");
    expect(c.vault.reveal("OPENAI_KEY")).toBe("sk-http-vault-aaaa");
    await stop(c);

    // 口令只出现在请求体里：日志、数据目录、主密钥目录的任何文件都没有
    const logs = e.logs.join("\n");
    const disk = allBytes(e.root);
    for (const p of [PASS, PASS2, WRONG]) {
      expect(logs).not.toContain(p);
      expect(disk.includes(Buffer.from(p, "utf8"))).toBe(false);
    }
  });

  it("忘了口令：锁定时重置，确认文字要对；放弃密钥、发通知、接着启动", async () => {
    const e = env();
    const a = make(e);
    await a.start();
    await put(a, "A", "sk-http-reset-aaaa");
    await put(a, "B", "sk-http-reset-bbbb");
    await a.vault.enablePassphrase(PASS);
    await stop(a);

    const b = make(e);
    await b.start();
    const cookie = await pair(b);
    expect(b.gate()).toBe("locked");
    const bad = await call(b, cookie, "POST", "/vault/reset", { confirmText: "放弃 1 个密钥", mode: "default" });
    expect(bad.status).toBe(400);
    expect(bad.json).toMatchObject({ error: { code: "bad_request" } });
    const res = await call(b, cookie, "POST", "/vault/reset", { confirmText: "放弃 2 个密钥", mode: "default" });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ deleted: ["A", "B"], vault: { mode: "default", secretCount: 0 } });
    await b.whenOpen();
    expect(b.gate()).toBe("open");
    expect(b.vault.reveal("A")).toBeNull();
    expect(b.store.find("notifications", { kind: "vault_reset" })).toHaveLength(1);
    // 解锁了就不能再重置
    expect((await call(b, cookie, "POST", "/vault/reset", { confirmText: "放弃 0 个密钥", mode: "default" })).status).toBe(409);
    expect(readKeyFile(e.keyFile)!.kind).toBe("raw");
  });
});
