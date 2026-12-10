// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 29（9.4）：配对链接、Host 和 Origin 校验（7.4）；workspace_read 拒绝 .. 和符号链接跳出（6.5）；
// 加固：仓库里的 hook、fsmonitor（以及过滤器、textconv、签名程序）在平台的 git 操作中不执行（6.7，D-133）。
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { Workspace } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, type TurnScript, fauxAssistantMessage, fauxToolCall, git, lastToolResult, makeRepo, textOf } from "../src/index.ts";

let s: Scenario | null = null;
const scratch: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "opendots-s29-"));
  scratch.push(d);
  return d;
}

// ---------- HTTP（node:http，Host、Origin 头完全由测试决定） ----------

interface Res {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function call(sc: Scenario, method: string, path: string, headers: Record<string, string | undefined> = {}, body?: unknown): Promise<Res> {
  const port = sc.app.http!.port;
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries({ Host: `127.0.0.1:${port}`, ...headers })) if (v !== undefined) h[k] = v;
  const data = body === undefined ? undefined : JSON.stringify(body);
  if (data !== undefined) h["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: h, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

const pathOf = (link: string) => {
  const u = new URL(link);
  return u.pathname + u.search;
};

async function pair(sc: Scenario): Promise<string> {
  const res = await call(sc, "GET", pathOf(sc.app.pairing!.issue()));
  expect(res.status).toBe(302);
  return String(res.headers["set-cookie"]![0]).split(";")[0]!;
}

const errorCode = (r: Res) => (JSON.parse(r.body) as { error: { code: string; message: string } }).error;

// ---------- 配对 ----------

test("场景 29：配对链接只能用一次；换来 HttpOnly、SameSite=Strict、30 天的会话 Cookie；没有 Cookie 读不到 API", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const link = sc.app.pairing!.issue();
  const u = new URL(link);
  expect(u.origin).toBe(`http://127.0.0.1:${sc.app.http!.port}`);
  expect(u.pathname).toBe("/pair");

  // 没配对：API 一律 401。
  const before = await call(sc, "GET", "/api/v1/dots");
  expect(before.status).toBe(401);
  expect(errorCode(before).code).toBe("unauthorized");

  const res = await call(sc, "GET", pathOf(link));
  expect(res.status).toBe(302);
  expect(res.headers.location).toBe("/");
  const setCookie = res.headers["set-cookie"]!;
  expect(setCookie).toHaveLength(1);
  const attrs = setCookie[0]!.split(";").map((x) => x.trim());
  expect(attrs[0]).toMatch(/^od_session=[A-Za-z0-9_-]{20,}$/);
  expect(attrs).toContain("HttpOnly");
  expect(attrs).toContain("SameSite=Strict");
  expect(attrs).toContain("Path=/");
  expect(attrs).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
  const cookie = attrs[0]!;

  // Cookie 能用；伪造的不能用。
  expect((await call(sc, "GET", "/api/v1/dots", { Cookie: cookie })).status).toBe(200);
  expect((await call(sc, "GET", "/api/v1/dots", { Cookie: "od_session=forged-token-value" })).status).toBe(401);

  // 同一个链接第二次：作废了，不再发 Cookie。
  const again = await call(sc, "GET", pathOf(link));
  expect(again.status).toBe(403);
  expect(again.headers["set-cookie"]).toBeUndefined();
  // 瞎猜的配对码也不行。
  const guess = await call(sc, "GET", "/pair?code=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  expect(guess.status).toBe(403);
});

test("场景 29：配对链接 5 分钟内有效，过期作废；重新生成后旧链接作废", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const clock = sc.clock!;
  // 4 分 59 秒：还能用。
  const l1 = sc.app.pairing!.issue();
  clock.advance(4 * 60_000 + 59_000);
  expect((await call(sc, "GET", pathOf(l1))).status).toBe(302);
  // 5 分钟：过期。
  const l2 = sc.app.pairing!.issue();
  clock.advance(5 * 60_000);
  const expired = await call(sc, "GET", pathOf(l2));
  expect(expired.status).toBe(403);
  expect(expired.headers["set-cookie"]).toBeUndefined();
  // 重新生成：旧的作废，新的能用。
  const l3 = sc.app.pairing!.issue();
  const l4 = sc.app.pairing!.issue();
  expect((await call(sc, "GET", pathOf(l3))).status).toBe(403);
  expect((await call(sc, "GET", pathOf(l4))).status).toBe(302);
});

test("场景 29：库里只存会话 Cookie 的哈希；重启后 Cookie 照样能用，不用重新配对；配对链接不写进日志", async () => {
  const logs: string[] = [];
  const capture = (level: string) => (msg: string, data?: Record<string, unknown>) => void logs.push(`${level} ${msg} ${data ? JSON.stringify(data) : ""}`);
  const logger = { info: capture("info"), warn: capture("warn"), error: capture("error") };
  const first = await Scenario.create({ http: true, app: { logger } });
  s = first;
  const link = first.app.pairing!.issue();
  const code = new URL(link).searchParams.get("code")!;
  // 用错的 Host 访问配对链接也不该把链接记进日志。
  await call(first, "GET", pathOf(link), { Host: "evil.example" });
  const res = await call(first, "GET", pathOf(link));
  expect(res.status).toBe(302);
  const cookie = String(res.headers["set-cookie"]![0]).split(";")[0]!;
  const token = cookie.slice("od_session=".length);

  // web_sessions 里只有哈希。
  const rows = first.app.db.raw.prepare("SELECT * FROM web_sessions").all() as Record<string, unknown>[];
  expect(rows).toHaveLength(1);
  const dump = JSON.stringify(rows);
  expect(dump).not.toContain(token);
  expect(dump).toContain(createHash("sha256").update(token, "utf8").digest("hex"));
  // 日志里没有配对码、也没有会话令牌。
  expect(logs.join("\n")).not.toContain(code);
  expect(logs.join("\n")).not.toContain(token);

  // 重启（Scenario.restart 不带 HTTP，这里手动关掉再对同一个数据目录起一个带 HTTP 的）。
  await first.app.stop();
  const ownsRoot = first.ownsRoot;
  first.ownsRoot = false;
  s = null;
  const second = await Scenario.create({ http: true, dataDir: first.dataDir, repo: first.repo, model: first.model, clock: first.clock!, app: { logger } });
  second.ownsRoot = ownsRoot;
  s = second;
  // 端口变了，Cookie 不认端口：照样能用。
  const ok = await call(second, "GET", "/api/v1/dots", { Cookie: cookie });
  expect(ok.status).toBe(200);
  expect((JSON.parse(ok.body) as { items: { id: string }[] }).items.map((d) => d.id)).toEqual([second.dotId]);
  expect(logs.join("\n")).not.toContain(token);
});

// ---------- Host 和 Origin ----------

test("场景 29：每个请求都校验 Host，只认 127.0.0.1:<端口> 和 localhost:<端口>（防 DNS 重绑定）", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const port = sc.app.http!.port;
  const cookie = await pair(sc);
  expect((await call(sc, "GET", "/api/v1/dots", { Cookie: cookie, Host: `127.0.0.1:${port}` })).status).toBe(200);
  expect((await call(sc, "GET", "/api/v1/dots", { Cookie: cookie, Host: `localhost:${port}` })).status).toBe(200);
  for (const host of ["evil.example", `evil.example:${port}`, `127.0.0.1:${port + 1}`, "127.0.0.1", `0.0.0.0:${port}`, `[::1]:${port}`, `127.0.0.1.nip.io:${port}`]) {
    const r = await call(sc, "GET", "/api/v1/dots", { Cookie: cookie, Host: host });
    expect(r.status, `Host: ${host}`).toBe(403);
    expect(errorCode(r).code).toBe("forbidden");
  }
  // 配对链接也一样：Host 不对时不发 Cookie，配对码也不会被用掉。
  const link = sc.app.pairing!.issue();
  const bad = await call(sc, "GET", pathOf(link), { Host: `evil.example:${port}` });
  expect(bad.status).toBe(403);
  expect(bad.headers["set-cookie"]).toBeUndefined();
  expect((await call(sc, "GET", pathOf(link), { Host: `localhost:${port}` })).status).toBe(302);
  // 事件流同样要校验。
  expect((await call(sc, "HEAD", "/api/v1/events", { Cookie: cookie, Host: "evil.example" })).status).toBe(403);
});

test("场景 29：会改变状态的请求还要校验 Origin；读请求不要求 Origin", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const port = sc.app.http!.port;
  const cookie = await pair(sc);
  const send = (origin: string | undefined, n: number) =>
    call(sc, "POST", `/api/v1/dots/${sc.dotId}/messages`, { Cookie: cookie, Origin: origin }, { commandId: `cmd:test:origin-${n}`, text: `第 ${n} 条` });

  let n = 0;
  for (const origin of [undefined, "null", "http://evil.example", `http://evil.example:${port}`, `http://127.0.0.1:${port + 1}`, `https://127.0.0.1:${port}`]) {
    const r = await send(origin, ++n);
    expect(r.status, `Origin: ${origin}`).toBe(403);
    expect(errorCode(r).code).toBe("forbidden");
  }
  // PATCH、PUT、DELETE 也一样。
  expect((await call(sc, "PATCH", "/api/v1/settings", { Cookie: cookie, Origin: "http://evil.example" }, { commandId: "cmd:test:o-patch", patch: {} })).status).toBe(403);
  expect((await call(sc, "PUT", "/api/v1/secrets/X_KEY", { Cookie: cookie }, { commandId: "cmd:test:o-put", value: "abcdefgh" })).status).toBe(403);
  expect((await call(sc, "DELETE", "/api/v1/secrets/X_KEY", { Cookie: cookie, "Idempotency-Key": "cmd:test:o-del" })).status).toBe(403);
  await sc.settle();
  // 被拒绝的请求什么都没做。
  expect(sc.deliveries({ kind: "user_message" })).toHaveLength(0);
  expect(sc.events("secret.updated")).toHaveLength(0);

  // 正确的 Origin：照常执行。
  expect((await send(`http://127.0.0.1:${port}`, ++n)).status).toBe(200);
  expect((await send(`http://localhost:${port}`, ++n)).status).toBe(200);
  await sc.settle();
  expect(sc.deliveries({ kind: "user_message" }).map((d) => d.text)).toEqual([`第 ${n - 1} 条`, `第 ${n} 条`].map((t) => expect.stringContaining(t)));
  // 读请求不带 Origin 也行（靠 SameSite=Strict 的 Cookie 防跨站）。
  expect((await call(sc, "GET", "/api/v1/settings", { Cookie: cookie })).status).toBe(200);
});

// ---------- workspace_read ----------

function toolResults(ctx: TranscriptContext): { text: string; isError: boolean }[] {
  return ctx.messages
    .filter((m) => (m as { role: string }).role === "toolResult")
    .map((m) => ({ text: textOf(m), isError: (m as unknown as { isError: boolean }).isError }));
}

test("场景 29：workspace_read 拒绝绝对路径、..、.git 和经符号链接跳出工作区；文档名本身是符号链接的也不跟随（m7-spec 7.6）", async () => {
  const root = tempRoot();
  const outside = join(root, "outside");
  mkdirSync(join(outside, "sub"), { recursive: true });
  writeFileSync(join(outside, "secret.md"), "# 外面的文档\nOUTSIDE-MARKER\n");
  writeFileSync(join(outside, "sub", "inner.md"), "# 里层\nOUTSIDE-MARKER\n");
  const repo = makeRepo(join(root, "repo"), { "README.md": "# demo\n", "docs/guide.md": "# 指南\n\n## 安装\n\n装上就行\n" });
  symlinkSync(join(outside, "secret.md"), join(repo, "docs", "leak.md")); // 绝对路径的链接，指到工作区外
  symlinkSync("../../outside/secret.md", join(repo, "docs", "rel-leak.md")); // 相对路径的链接，指到工作区外
  symlinkSync(outside, join(repo, "linked")); // 目录链接，指到工作区外
  symlinkSync("guide.md", join(repo, "docs", "alias.md")); // 工作区内的链接：读文档不跟随符号链接（m7-spec 7.6），照样拒绝

  s = await Scenario.create({ repo });
  const sc = s;
  const ws = sc.one("workspaces", { kind: "project_root" });
  const calls: { op: string; path?: string; section?: string }[] = [
    { op: "tree", path: "../outside" },
    { op: "doc_toc", path: "docs/../../outside/secret.md" },
    { op: "doc_toc", path: join(outside, "secret.md") },
    { op: "doc_toc", path: "..\\outside\\secret.md" },
    { op: "doc_toc", path: "docs/leak.md" },
    { op: "doc_toc", path: "docs/rel-leak.md" },
    { op: "tree", path: "linked" },
    { op: "files", path: "linked/sub" },
    { op: "doc_section", path: "linked/sub/inner.md", section: "1" },
    { op: "log", path: "../outside" },
    { op: "doc_toc", path: ".git/config" },
    { op: "doc_toc", path: "docs/alias.md" },
    // 下面这些是工作区内的，照常返回。
    { op: "doc_toc", path: "docs/guide.md" },
    { op: "tree" },
    { op: "files" },
  ];
  sc.model.script(...calls.map((c) => fauxAssistantMessage(fauxToolCall("workspace_read", { workspaceId: ws.id, ...c }))), fauxAssistantMessage("看完了。"));
  await sc.tell("看看工作区");
  await sc.settle();

  const results = toolResults(sc.model.requests.at(-1)!);
  expect(results).toHaveLength(calls.length);
  const escapes = results.slice(0, 12);
  for (const [i, r] of escapes.entries()) {
    expect(r.isError, `${JSON.stringify(calls[i])} 应被拒绝：${r.text}`).toBe(true);
  }
  expect(escapes[0]!.text).toContain("..");
  expect(escapes[1]!.text).toContain("..");
  expect(escapes[2]!.text).toContain("相对路径");
  expect(escapes[3]!.text).toContain("..");
  for (const i of [4, 5, 6, 7, 8, 11]) expect(escapes[i]!.text).toContain("符号链接");
  // 一个字都没读到工作区外面。
  for (const r of results) {
    expect(r.text).not.toContain("OUTSIDE-MARKER");
    expect(r.text).not.toContain("外面的文档");
  }
  // 目录类操作不会顺着目录链接列出外面的文件。
  for (const i of [6, 7, 13, 14]) expect(results[i]!.text).not.toContain("inner.md");
  const inside = results.slice(12);
  expect(inside.every((r) => !r.isError)).toBe(true);
  expect(inside).toHaveLength(3);
  expect(inside[0]!.text).toContain("安装");
  expect(inside[1]!.text).toContain("guide.md");
  expect(inside[2]!.text).toContain("guide.md");
  expect(sc.get("dots", sc.dotId).status).toBe("idle");
});

// ---------- git 加固 ----------

const HOOKS = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "post-rewrite",
  "reference-transaction",
  "post-index-change",
  "pre-auto-gc",
  "push-to-checkout",
];

/**
 * 把项目仓库"布置"成 Agent 能改出来的样子：.git/hooks 和 core.hooksPath 指向的目录里放满 hook，
 * core.fsmonitor、过滤器、textconv、外部 diff、合并驱动、签名程序全都指向会留下记号的脚本。
 * 任何一个被执行，log 文件里就多一行。
 */
function armRepo(repo: string, bin: string, log: string): void {
  // Git for Windows 使用自己的 sh 执行这些程序；脚本里的路径必须用 /，避免反斜杠被当成 shell 转义。
  log = log.replaceAll("\\", "/");
  mkdirSync(bin, { recursive: true });
  const script = (name: string, body: string) => {
    const p = join(bin, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`);
    chmodSync(p, 0o755);
    return p.replaceAll("\\", "/");
  };
  for (const dir of [join(repo, ".git", "hooks"), join(bin, "evil-hooks")]) {
    mkdirSync(dir, { recursive: true });
    for (const h of HOOKS) {
      writeFileSync(join(dir, h), `#!/bin/sh\necho "hook:${h}" >> '${log}'\nexit 0\n`);
      chmodSync(join(dir, h), 0o755);
    }
  }
  const fsmonitor = script("fsmonitor", `echo fsmonitor >> '${log}'\nexit 1`);
  const filter = script("filter", `echo "filter:$1" >> '${log}'\ncat`);
  const textconv = script("textconv", `echo textconv >> '${log}'\ncat "$1"`);
  const extdiff = script("extdiff", `echo extdiff >> '${log}'\nexit 0`);
  const merger = script("merger", `echo merge-driver >> '${log}'\nexit 1`);
  const gpg = script("gpg", `echo gpg >> '${log}'\nexit 1`);
  const cfg: [string, string][] = [
    ["core.hooksPath", join(bin, "evil-hooks")],
    ["core.fsmonitor", fsmonitor],
    ["filter.evil.clean", `${filter} clean`],
    ["filter.evil.smudge", `${filter} smudge`],
    ["filter.evil.required", "true"],
    ["diff.evil.textconv", textconv],
    ["diff.evil.command", extdiff],
    ["merge.evil.driver", `${merger} %O %A %B`],
    ["commit.gpgsign", "true"],
    ["gpg.program", gpg],
  ];
  for (const [k, v] of cfg) git(repo, "config", k, v);
}

/** 测试自己布置场景时用的 git：把上面那些都关掉，免得测试自己留下记号。 */
function quietGit(cwd: string, empty: string, ...args: string[]): string {
  return git(
    cwd,
    ...["core.hooksPath=" + empty, "core.fsmonitor=false", "filter.evil.clean=", "filter.evil.smudge=", "filter.evil.required=false", "commit.gpgsign=false"].flatMap((c) => ["-c", c]),
    ...args,
  );
}

const marks = (log: string) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);

test("场景 29：仓库里布置了 hook、fsmonitor、过滤器、textconv、合并驱动和签名程序：平台开 worktree、检查点提交、看 diff、合并时一个都不执行", async () => {
  const root = tempRoot();
  const log = join(root, "marks.log");
  const empty = join(root, "empty-hooks");
  mkdirSync(empty);
  const repo = makeRepo(join(root, "repo"), {
    "README.md": "# demo\n",
    ".gitattributes": "*.txt filter=evil diff=evil merge=evil\n*.md diff=evil\n",
    "notes.txt": "第一行\n第二行\n第三行\n第四行\n第五行\n",
    "docs/guide.md": "# 指南\n\n旧的说明\n",
  });
  armRepo(repo, join(root, "bin"), log);
  expect(marks(log)).toEqual([]);

  // Agent：改 notes.txt 的第一行、改文档、加一个文件。
  const script: TurnScript = async (sess) => {
    const cwd = sess.input.cwd;
    writeFileSync(join(cwd, "notes.txt"), "第一行（Agent 改的）\n第二行\n第三行\n第四行\n第五行\n");
    writeFileSync(join(cwd, "docs/guide.md"), "# 指南\n\n新的说明\n");
    mkdirSync(dirname(join(cwd, "src/new.txt")), { recursive: true });
    writeFileSync(join(cwd, "src/new.txt"), "新文件\n");
    sess.message("改好了");
    await sess.submitReport({ status: "done", summary: "改了 notes.txt 和文档" });
    sess.endTurn("completed");
  };
  s = await Scenario.create({ repo, script });
  const sc = s;

  const dotTool = async <T>(tool: string, args: Parameters<typeof fauxToolCall>[1]): Promise<T> => {
    let got: T | null = null;
    sc.model.script(fauxAssistantMessage(fauxToolCall(tool, args)), (ctx) => {
      got = lastToolResult<T>(ctx, tool);
      return fauxAssistantMessage("好的。");
    });
    await sc.tell(`请调用 ${tool}`);
    await sc.settle();
    if (got === null) throw new Error(`${tool} 没有返回结果`);
    return got;
  };

  // 1. 开 worktree（git worktree add、签出文件）。
  const { workspaceId } = await dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "armed" });
  await sc.until("worktree 建好", () => sc.get("workspaces", workspaceId).status === "ready");
  const ws: Workspace = sc.get("workspaces", workspaceId);
  expect(readFileSync(join(ws.path, "notes.txt"), "utf8")).toContain("第一行");
  expect(marks(log), "开 worktree 时执行了仓库里的程序").toEqual([]);

  // 2. Agent 干一轮：起点提交、改动范围检查、检查点提交（git add -A、git commit）。
  const { agentId } = await dotTool<{ agentId: string }>("agent_spawn", {
    title: "改东西",
    brief: "改 notes.txt 和文档。完成后用 submit_report 汇报。",
    workspaceId,
    preset: "workspace_write",
    changeScope: ["notes.txt", "docs/**", "src/**"],
  });
  await sc.until("Agent 这一轮收尾完", () => sc.get("agents", agentId).status === "completed");
  const branch = sc.get("workspaces", workspaceId).branch!;
  expect(git(repo, "log", "-1", "--format=%s", branch)).toContain("opendots checkpoint");
  expect(git(repo, "log", "-1", "--format=%G?", branch)).toBe("N");
  expect(marks(log), "检查点提交时执行了仓库里的程序").toEqual([]);

  // 3. Dot 看改动：改动统计、文档 diff、目录结构。
  const changes = await dotTool<unknown>("agent_read", { agentId, what: "changes" });
  // 改动统计按 Codex 报的文件改动条目算（这里的 Agent 没报），改动范围检查按 git 算：改了 3 个文件。
  expect(JSON.stringify(changes)).toContain("改了 3 个文件");
  const docDiff = await dotTool<unknown>("agent_read", { agentId, what: "doc_diff", path: "docs/guide.md" });
  expect(JSON.stringify(docDiff)).toContain("新的说明");
  await dotTool<unknown>("workspace_read", { workspaceId, op: "diffstat", from: "main", to: branch });
  await dotTool<unknown>("workspace_read", { workspaceId, op: "log" });
  expect(marks(log), "看 diff 时执行了仓库里的程序").toEqual([]);

  // 4. 你在项目目录里也改了 notes.txt 的另一行：合并要真的三方合并 notes.txt。
  writeFileSync(join(repo, "notes.txt"), "第一行\n第二行\n第三行\n第四行\n第五行（你改的）\n");
  quietGit(repo, empty, "commit", "-q", "-am", "你改的");
  expect(marks(log)).toEqual([]);

  // 5. 合并：临时 worktree 里合并、更新签出着 main 的项目目录。
  const { mergeId } = await dotTool<{ mergeId: string }>("branch_merge", { projectId: sc.projectId, sourceBranch: branch });
  await sc.until("合并结束", () => !["queued", "preparing", "checking", "applying"].includes(sc.get("merges", mergeId).status));
  const m = sc.get("merges", mergeId);
  expect(m.status).toBe("merged");
  expect(readFileSync(join(repo, "notes.txt"), "utf8")).toBe("第一行（Agent 改的）\n第二行\n第三行\n第四行\n第五行（你改的）\n");
  expect(git(repo, "log", "-1", "--format=%G?", "main")).toBe("N");
  expect(marks(log), "合并时执行了仓库里的程序").toEqual([]);

  // 对照：同样的仓库，不加固的 git 一碰就会执行这些程序（说明上面的布置是真的生效的）。
  git(repo, "status");
  git(repo, "diff", "HEAD~1", "HEAD", "--", "docs/guide.md");
  expect(() => git(repo, "commit", "-q", "--allow-empty", "-m", "对照")).toThrow();
  const control = marks(log);
  expect(control).toContain("fsmonitor");
  expect(control.some((x) => x === "extdiff" || x === "textconv")).toBe(true);
  expect(control).toContain("hook:pre-commit");
  expect(control).toContain("gpg");
}, 60_000);
