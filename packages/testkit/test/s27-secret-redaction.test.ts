// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 27（9.4）：入库前替换密钥值；清除泄露内容（D-134 第 4、5 点，m1-spec 5.4、7.2）。
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, lastToolResult, type ScenarioOptions, type TurnScript } from "../src/index.ts";

let s: Scenario | null = null;
const scratch: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * 起场景：数据目录和项目目录放在内存盘上（有的话），每条命令一个 synchronous=FULL 的事务，普通磁盘上太慢。
 * 复用数据目录的场景不会自动建项目和 Dot，这里照外壳的做法建。
 */
async function scenario(opts: ScenarioOptions): Promise<Scenario> {
  const root = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "opendots-s27-"));
  scratch.push(root);
  const sc = await Scenario.create({ ...opts, dataDir: join(root, "data") });
  const prj = (await sc.run("user", { type: "project.create", payload: { name: "demo", rootPath: sc.repo, isGitRepo: true, defaultBranch: "main" } })) as { projectId: string };
  sc.projectId = prj.projectId;
  const dot = (await sc.run("user", {
    type: "dot.create",
    payload: { workflowPolicy: "off", name: "小点", charter: "帮你管项目", model: { provider: "faux", modelId: "faux-1" }, projectIds: [sc.projectId] },
  })) as { dotId: string };
  sc.dotId = dot.dotId;
  await sc.settle();
  return sc;
}

/**
 * 测试用的"codex sandbox"替身（不是真的 Codex）：跳过沙箱参数，在 -C 指定的目录里直接执行 -- 后面的命令。
 * 项目检查走 codexBinary 跑，这样检查命令能在测试里真的执行、产生输出文件。
 */
function stubSandboxBinary(): string {
  const dir = mkdtempSync(join(tmpdir(), "opendots-s27-bin-"));
  scratch.push(dir);
  const bin = join(dir, "codex-sandbox-stub");
  writeFileSync(
    bin,
    '#!/bin/sh\ncwd=.\nwhile [ $# -gt 0 ]; do\n  case "$1" in\n    -C) cwd=$2; shift 2 ;;\n    --) shift; break ;;\n    *) shift ;;\n  esac\ndone\ncd "$cwd" && exec "$@"\n',
  );
  chmodSync(bin, 0o755);
  return bin;
}

// ---------- HTTP（node:http，Host 头完全由测试决定） ----------

interface Res {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function call(sc: Scenario, method: string, path: string, opts: { cookie?: string; body?: unknown; origin?: boolean } = {}): Promise<Res> {
  const port = sc.app.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.origin !== false && method !== "GET") headers.Origin = `http://127.0.0.1:${port}`;
  const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  if (data !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

async function pair(sc: Scenario): Promise<string> {
  const link = new URL(sc.app.pairing!.issue());
  const res = await call(sc, "GET", link.pathname + link.search);
  expect(res.status).toBe(302);
  return String(res.headers["set-cookie"]![0]).split(";")[0]!;
}

// ---------- 存储里找字符串 ----------

/** 数据库里所有表的所有行（BLOB 转成十六进制，免得误判）。 */
function dbText(sc: Scenario): string {
  const raw = sc.app.db.raw;
  const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  let out = "";
  for (const t of tables) {
    for (const row of raw.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[]) {
      out += `${t} ${JSON.stringify(row, (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v))}\n`;
    }
  }
  return out;
}

/** 数据目录下的文本文件（不含 SQLite 自己的文件），返回含有 needle 的文件。 */
function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && !/\.(db|sqlite)(-wal|-shm)?$/.test(ent.name) && !/-(wal|shm)$/.test(ent.name)) {
        if (readFileSync(p).includes(Buffer.from(needle))) hits.push(p);
      }
    }
  };
  walk(dir);
  return hits;
}

/** SQLite 自己的文件（主库、WAL）里有没有这些字节。 */
function sqliteFilesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && (/\.(db|sqlite)(-wal)?$/.test(ent.name) || /-wal$/.test(ent.name)) && statSync(p).size > 0) {
        if (readFileSync(p).includes(Buffer.from(needle))) hits.push(p);
      }
    }
  };
  walk(dir);
  return hits;
}

/** Agent 在一轮里把某个值写进消息、短命令输出、超长命令输出（会另存成文件）和超长汇报（全文另存成文件）。 */
function leakingAgent(value: () => string): TurnScript {
  return async (sess) => {
    const v = value();
    sess.message(`我在环境里看到 TOKEN=${v}`);
    sess.command("env | grep TOKEN", "completed", `TOKEN=${v}\n`);
    sess.command("cat build.log", "completed", `${"构建日志 ".repeat(2000)}\nTOKEN=${v}\n`);
    await sess.submitReport({ status: "done", summary: `用了密钥 ${v} 跑通了`, changes: "无", openIssues: `${v}\n${"细节 ".repeat(3000)}` });
    sess.endTurn("completed");
  };
}

/** 让 Dot 派一个 Agent，等这一轮结束、汇报送到 Dot。 */
async function spawnAndFinish(sc: Scenario): Promise<string> {
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "leak" })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: "跑一下",
          brief: "跑一下构建，完成后用 submit_report 汇报。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset: "workspace_write",
        }),
      ),
    fauxAssistantMessage("派好了。"),
  );
  await sc.tell("派个 Agent 跑一下构建");
  await sc.until("汇报送到 Dot", () => sc.deliveries({ kind: "agent_report" }).some((d) => d.status === "delivered"));
  return sc.one("agents").id;
}

const SECRET = "sk-live-OPENDOTS-0123456789abcdef";
const PLACEHOLDER = "‹secret:OPENAI_API_KEY›";

test("场景 27：密钥经 HTTP 写入后只存密文，没有读取接口", async () => {
  s = await scenario({ http: true });
  const sc = s;
  const cookie = await pair(sc);
  const put = await call(sc, "PUT", "/api/v1/secrets/OPENAI_API_KEY", { cookie, body: { commandId: "cmd:test:secret-1", value: SECRET } });
  expect(put.status).toBe(200);
  expect(put.body).not.toContain(SECRET);
  expect(JSON.parse(put.body)).toMatchObject({ commandId: "cmd:test:secret-1", result: { name: "OPENAI_API_KEY" } });
  // 写请求要校验 Origin：没有 Origin 的被拒绝。
  const noOrigin = await call(sc, "PUT", "/api/v1/secrets/OTHER", { cookie, body: { commandId: "cmd:test:secret-2", value: "abcd-efgh-ijkl" }, origin: false });
  expect(noOrigin.status).toBe(403);

  // 库里只有密文：secrets 表、事件、回执都不含明文。
  const row = sc.app.db.raw.prepare("SELECT ciphertext FROM secrets WHERE secret_id = ?").get("OPENAI_API_KEY") as { ciphertext: Uint8Array };
  expect(Buffer.from(row.ciphertext).includes(Buffer.from(SECRET))).toBe(false);
  expect(dbText(sc)).not.toContain(SECRET);
  expect(sc.events("secret.updated")).toHaveLength(1);
  // 平台自己能解密（启动 Agent 时注入用）。
  expect(sc.app.vault.reveal("OPENAI_API_KEY")).toBe(SECRET);
  // 没有读取接口（D-72）。
  expect((await call(sc, "GET", "/api/v1/secrets/OPENAI_API_KEY", { cookie })).status).toBe(404);
  expect((await call(sc, "GET", "/api/v1/secrets", { cookie })).status).toBe(404);
});

test("场景 27：已知密钥出现在 Agent 消息、命令输出、汇报里：入库前换成占位符，Dot 的上下文里也看不到", async () => {
  s = await scenario({ http: true, script: leakingAgent(() => SECRET) });
  const sc = s;
  const cookie = await pair(sc);
  expect((await call(sc, "PUT", "/api/v1/secrets/OPENAI_API_KEY", { cookie, body: { commandId: "cmd:test:secret-1", value: SECRET } })).status).toBe(200);
  const agentId = await spawnAndFinish(sc);

  // 数据库里（事件、读模型、投递、Dot 的消息、回执、动作）哪里都没有明文。
  const text = dbText(sc);
  expect(text).not.toContain(SECRET);
  const items = sc.find("items", { agentId });
  expect(items.find((i) => i.type === "assistant_message")!.text).toBe(`我在环境里看到 TOKEN=${PLACEHOLDER}`);
  const cmds = items.filter((i) => i.type === "command");
  expect(cmds).toHaveLength(2);
  for (const c of cmds) expect(c.outputTail).toContain(`TOKEN=${PLACEHOLDER}`);
  const turn = sc.one("agentTurns", { agentId });
  expect(turn.report!.summary).toBe(`用了密钥 ${PLACEHOLDER} 跑通了`);
  // Dot 收到的汇报、Dot 的上下文：占位符，不是密钥。
  expect(sc.deliveries({ kind: "agent_report" })[0]!.text).toContain(PLACEHOLDER);
  const seen = sc.model.requests.map(allText).join("\n");
  expect(seen).not.toContain(SECRET);
  expect(seen).toContain(PLACEHOLDER);
  // 读接口返回的也是占位符。
  const agentRes = await call(sc, "GET", `/api/v1/agents/${agentId}/items`, { cookie });
  expect(agentRes.status).toBe(200);
  expect(agentRes.body).not.toContain(SECRET);
});

test("场景 27：超长命令输出另存成文件时，文件里同样换成占位符（D-134 第 4 点：输出入库前脱敏）", async () => {
  s = await scenario({ http: true, script: leakingAgent(() => SECRET) });
  const sc = s;
  const cookie = await pair(sc);
  expect((await call(sc, "PUT", "/api/v1/secrets/OPENAI_API_KEY", { cookie, body: { commandId: "cmd:test:secret-1", value: SECRET } })).status).toBe(200);
  const agentId = await spawnAndFinish(sc);

  const long = sc.find("items", { agentId }).find((i) => i.type === "command" && i.outputFile)!;
  expect(long).toBeDefined();
  // 完整输出存在数据目录下（D-129）。
  const file = readFileSync(long.outputFile!, "utf8");
  expect(file).toContain("构建日志");
  // 文件和读接口里都不应出现密钥明文，应是占位符。
  expect(file.includes(SECRET), `完整输出文件 ${long.outputFile} 里有密钥明文`).toBe(false);
  expect(file).toContain(`TOKEN=${PLACEHOLDER}`);
  const out = await call(sc, "GET", `/api/v1/agents/${agentId}/items/${encodeURIComponent(long.id)}/output`, { cookie });
  expect(out.status).toBe(200);
  expect(out.body.includes(SECRET), "完整输出接口返回了密钥明文").toBe(false);
});

test("场景 27：超长汇报全文另存成文件时，文件里同样换成占位符（D-134 第 4 点）", async () => {
  s = await scenario({ http: true, script: leakingAgent(() => SECRET) });
  const sc = s;
  const cookie = await pair(sc);
  expect((await call(sc, "PUT", "/api/v1/secrets/OPENAI_API_KEY", { cookie, body: { commandId: "cmd:test:secret-1", value: SECRET } })).status).toBe(200);
  const agentId = await spawnAndFinish(sc);

  const turn = sc.one("agentTurns", { agentId });
  expect(turn.reportFile).not.toBeNull();
  const file = readFileSync(turn.reportFile!, "utf8");
  expect(file).toContain("细节");
  expect(file.includes(SECRET), `汇报全文文件 ${turn.reportFile} 里有密钥明文`).toBe(false);
  const rep = await call(sc, "GET", `/api/v1/agents/${agentId}/turns/${turn.id}/report`, { cookie });
  expect(rep.status).toBe(200);
  expect(rep.body.includes(SECRET), "汇报全文接口返回了密钥明文").toBe(false);
  // 数据目录下哪个文件都不该有。
  expect(filesContaining(sc.dataDir, SECRET)).toEqual([]);
});

test("场景 27：项目检查的完整输出文件里同样换成占位符（D-134 第 4 点）", async () => {
  s = await scenario({
    http: true,
    files: { "README.md": "# demo\n", "fixtures/env.txt": `TOKEN=${SECRET}\n` },
    app: { codexBinary: stubSandboxBinary() },
    script: async (sess) => {
      await sess.submitReport({ status: "done", summary: "改好了" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  const cookie = await pair(sc);
  expect((await call(sc, "PUT", "/api/v1/secrets/OPENAI_API_KEY", { cookie, body: { commandId: "cmd:test:secret-1", value: SECRET } })).status).toBe(200);
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "env", commandLine: "cat fixtures/env.txt" } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
  await spawnAndFinish(sc);
  await sc.until("检查跑完", () => sc.find("checkRuns")[0]?.status === "passed");

  const result = sc.one("checkRuns").results[0]!;
  // 输出尾部（进了事件和读模型）已经换成占位符。
  expect(result.outputTail).toBe(`TOKEN=${PLACEHOLDER}`);
  expect(dbText(sc)).not.toContain(SECRET);
  // 完整输出文件也应如此。
  expect(result.outputFile).not.toBeNull();
  const file = readFileSync(result.outputFile!, "utf8");
  expect(file.includes(SECRET), `检查完整输出文件 ${result.outputFile} 里有密钥明文`).toBe(false);
  expect(file).toContain(`TOKEN=${PLACEHOLDER}`);
  const out = await call(sc, "GET", `/api/v1/check-runs/${sc.one("checkRuns").id}/output?index=0`, { cookie });
  expect(out.status).toBe(200);
  expect(out.body.includes(SECRET), "检查完整输出接口返回了密钥明文").toBe(false);
});

const LEAK = "ghp_leakedTOKEN_abcdef123456";

test("场景 27：清除泄露内容：给出泄露的值，含有它的事件、读模型和文件原地改写，追加一条 leak.purged", async () => {
  s = await scenario({ http: true, script: leakingAgent(() => LEAK) });
  const sc = s;
  const cookie = await pair(sc);
  const agentId = await spawnAndFinish(sc);

  // 这个值不是已知的密钥：原样入库了（这正是要清除的泄露）。
  expect(dbText(sc)).toContain(LEAK);
  expect(filesContaining(sc.dataDir, LEAK).length).toBeGreaterThanOrEqual(2);
  const eventsBefore = sc.events().length;

  const res = await call(sc, "POST", "/api/v1/maintenance/purge-leak", { cookie, body: { commandId: "cmd:test:purge-1", values: [LEAK] } });
  expect(res.status).toBe(200);
  expect(res.body).not.toContain(LEAK);
  await sc.settle();

  // 事件、读模型、投递、Dot 的消息里都没有了；改写成占位符。
  expect(dbText(sc)).not.toContain(LEAK);
  const items = sc.find("items", { agentId });
  expect(items.find((i) => i.type === "assistant_message")!.text).toBe("我在环境里看到 TOKEN=‹secret:leaked›");
  expect(sc.one("agentTurns", { agentId }).report!.summary).toBe("用了密钥 ‹secret:leaked› 跑通了");
  expect(sc.events().some((e) => JSON.stringify(e.payload).includes("‹secret:leaked›"))).toBe(true);
  // 文件也原地改写了。
  expect(filesContaining(sc.dataDir, LEAK)).toEqual([]);
  const long = items.find((i) => i.type === "command" && i.outputFile)!;
  expect(readFileSync(long.outputFile!, "utf8")).toContain("TOKEN=‹secret:leaked›");
  // 事件没有被删，只追加了一条 leak.purged，记下改写了多少。
  expect(sc.events()).toHaveLength(eventsBefore + 1);
  const purged = sc.events("leak.purged");
  expect(purged).toHaveLength(1);
  const p = purged[0]!.payload as { valueCount: number; rewrittenEvents: number; rewrittenFiles: number; secretNames: string[] };
  expect(p.valueCount).toBe(1);
  expect(p.rewrittenEvents).toBeGreaterThan(0);
  expect(p.rewrittenFiles).toBeGreaterThanOrEqual(2);
  expect(p.secretNames).toEqual([]);
  // 同一命令重试：命中回执，不再改写一遍，也不再追加事件。
  const again = await call(sc, "POST", "/api/v1/maintenance/purge-leak", { cookie, body: { commandId: "cmd:test:purge-1", values: [LEAK] } });
  expect(again.status).toBe(200);
  expect(sc.events("leak.purged")).toHaveLength(1);
});

test("场景 27：清除泄露内容：按密钥名清除写入密钥之前就已经入库的值", async () => {
  s = await scenario({ http: true, script: leakingAgent(() => LEAK) });
  const sc = s;
  const cookie = await pair(sc);
  await spawnAndFinish(sc);
  expect(dbText(sc)).toContain(LEAK);

  // 事后才把它登记成密钥：之后的入库会脱敏，之前的要靠清除。
  expect((await call(sc, "PUT", "/api/v1/secrets/GH_TOKEN", { cookie, body: { commandId: "cmd:test:secret-gh", value: LEAK } })).status).toBe(200);
  const res = await call(sc, "POST", "/api/v1/maintenance/purge-leak", { cookie, body: { commandId: "cmd:test:purge-2", secretNames: ["GH_TOKEN"] } });
  expect(res.status).toBe(200);
  await sc.settle();
  expect(dbText(sc)).not.toContain(LEAK);
  expect(filesContaining(sc.dataDir, LEAK)).toEqual([]);
  expect(sc.find("items", {}).find((i) => i.type === "assistant_message")!.text).toBe("我在环境里看到 TOKEN=‹secret:GH_TOKEN›");
  const p = sc.events("leak.purged")[0]!.payload as { secretNames: string[]; valueCount: number };
  expect(p.secretNames).toEqual(["GH_TOKEN"]);
  expect(p.valueCount).toBe(1);
});

test("场景 27：清除之后，SQLite 的库文件和 WAL 里也不再留着泄露值的旧字节", async () => {
  s = await scenario({ http: true, script: leakingAgent(() => LEAK) });
  const sc = s;
  const cookie = await pair(sc);
  await spawnAndFinish(sc);
  expect((await call(sc, "POST", "/api/v1/maintenance/purge-leak", { cookie, body: { commandId: "cmd:test:purge-3", values: [LEAK] } })).status).toBe(200);
  await sc.settle();
  expect(dbText(sc)).not.toContain(LEAK);
  // 原地改写之后，被替换掉的旧页面不应还留在数据目录里（备份数据目录就会把泄露值带走）。
  expect(sqliteFilesContaining(sc.dataDir, LEAK)).toEqual([]);
});
