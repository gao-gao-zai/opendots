// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 160（m6-spec 11.4、5.6，不变量 1、12）：控制模式下的核对式配对。用假托盘照托盘的做法起真的 main.ts。
// - 窗口外的申请：403，托盘收不到 pair.confirm（不弹窗）；
// - 托盘"打开"（没有任何网页会话）：回不带码的 /pair，配对页由服务自己给（不靠网页的构建产物）；
// - 托盘点"不是"：页面问到 rejected，拿不到会话；
// - 同一个窗口里两个申请：第二个 409，托盘收到 pair.cancel {reason: duplicate}，第一个问到 cancelled，托盘晚到的"是我"也不算；
// - 托盘点"是我"：页面带等待凭证（只在 HttpOnly、SameSite=Strict 的 Cookie 里）取到会话 Cookie；托盘收到"刚有一个浏览器完成了配对"，
//   点它去会话列表；再"打开"回普通地址；
// - 2 分钟没核对：托盘收到 pair.cancel {reason: expired}，页面问到 expired（另一台机器上同时跑，真等 2 分钟：不给服务加缩短时间的后门）；
// - 不变量 1：6 位数字、等待凭证、会话令牌不在 stderr、日志目录（含崩溃日志）、数据目录的任何文件（含数据库的原始字节）、事件表、
//   服务和子进程的命令行里；stdout 上 6 位数字只在给托盘的 pair.confirm 里，等待凭证一处都没有；
// - 重启以后：配对窗口、申请都不留（旧的申请问不到，申请回 403）；配好的会话照样能用，"打开"回普通地址。
// 不调任何模型；PATH 里只有 git 和 node。
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test } from "vitest";
import { FakeTray, pairPagePoll, pairPageRequest, pairPageWait, processChildren, trayWebClient, type TrayRun } from "../src/index.ts";

const linux = process.platform === "linux";
/** 申请等核对的时间（control/pairing.ts 的 PAIR_REQUEST_TTL_MS）。 */
const PAIR_TTL_MS = 2 * 60_000;

let trays: FakeTray[] = [];
afterEach(async () => {
  for (const t of trays.splice(0)) await t.close();
});

function portOf(run: TrayRun): number {
  return Number(new URL(run.lastState()!.url!).port);
}

async function openRun(t: FakeTray): Promise<TrayRun> {
  const run = t.launch();
  await run.waitFor("hello");
  run.hello();
  await run.waitForState((s) => s.phase === "open", { label: "state.phase 是 open" });
  return run;
}

/** 托盘发一条，等它的回答（stdout 是按顺序的：之前写出的消息都已经收到了）。 */
async function ask<T extends "open.url" | "pairing">(run: TrayRun, msg: { t: "open"; notifyId?: string } | { t: "pairing" }, reply: T) {
  const from = run.messages.length;
  run.send(msg);
  return run.waitFor(reply, () => true, { from });
}

/** 机器上所有的普通文件（不跟符号链接：临时 bin 里的 git、node 是链接）。 */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...filesUnder(p));
    else if (st.isFile()) out.push(p);
  }
  return out;
}

/** 6 位数字单独出现（前后不是数字；时间戳、编号里碰巧有这 6 位不算）。 */
function hasCode(text: string, code: string): boolean {
  return new RegExp(`(?<![0-9])${code}(?![0-9])`).test(text);
}

/** 命令行（/proc/<pid>/cmdline，读不到为空）。 */
function cmdline(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8");
  } catch {
    return "";
  }
}

/** 不变量 1：这台机器上（服务已经退出）哪里都没有这些数字、凭证。 */
function expectNoSecretsLeft(t: FakeTray, runs: TrayRun[], codes: string[], tokens: string[], cmdlines: string[]): void {
  expect(codes.length).toBeGreaterThan(0);
  for (const c of codes) expect(c).toMatch(/^\d{6}$/);
  const places: { where: string; text: string }[] = [];
  for (const r of runs) places.push({ where: `stderr（${r.pid}）`, text: r.stderr() });
  for (const f of filesUnder(t.root)) places.push({ where: f, text: readFileSync(f).toString("latin1") });
  const db = new DatabaseSync(join(t.dataDir!, "opendots.db"), { readOnly: true });
  try {
    places.push({ where: "事件表", text: JSON.stringify(db.prepare("SELECT * FROM events").all()) });
  } finally {
    db.close();
  }
  places.push({ where: "命令行", text: cmdlines.join("\n") });
  // 日志目录真的有东西（不是因为没写日志才搜不到）
  expect(filesUnder(join(t.dataDir!, "logs")).length).toBeGreaterThan(0);
  for (const p of places) {
    for (const c of codes) expect(hasCode(p.text, c), `${p.where} 里有 6 位数字`).toBe(false);
    for (const k of tokens) expect(p.text.includes(k), `${p.where} 里有凭证`).toBe(false);
  }
  // stdout：数字只在 pair.confirm 里，凭证一处都没有
  for (const r of runs) {
    for (const line of r.stdoutLines) {
      for (const k of tokens) expect(line.includes(k)).toBe(false);
      if (!line.includes('"pair.confirm"')) for (const c of codes) expect(hasCode(line, c), `stdout 的 ${line}`).toBe(false);
    }
    expect(r.nonProtocol).toEqual([]);
  }
}

/** 另一台机器上：申请了不核对，2 分钟后作废。 */
async function expiryOnOtherMachine(t: FakeTray): Promise<void> {
  const run = await openRun(t);
  const port = portOf(run);
  const from = run.messages.length;
  await ask(run, { t: "pairing" }, "pairing");
  const req = await pairPageRequest(port);
  expect(req.status).toBe(201);
  const confirm = await run.waitFor("pair.confirm", (m) => m.requestId === req.requestId, { from });
  expect(confirm.code).toBe(req.code);
  const cancel = await run.waitFor("pair.cancel", (m) => m.requestId === req.requestId, { from, timeoutMs: PAIR_TTL_MS + 30_000, label: "2 分钟后的 pair.cancel" });
  expect(cancel).toEqual({ t: "pair.cancel", requestId: req.requestId, reason: "expired" });
  // 托盘晚到的"是我"不算
  run.send({ t: "pair.answer", requestId: req.requestId!, ok: true });
  await ask(run, { t: "pairing" }, "pairing");
  const late = await pairPagePoll(port, req.requestId!, req.waitCookie);
  expect(late.state).toBe("expired");
  expect(late.sessionCookie).toBeNull();
  const cmd = [cmdline(run.pid), ...run.childPids().map(cmdline)];
  run.send({ t: "shutdown", reason: "user" });
  expect((await run.waitExit()).code).toBe(0);
  expectNoSecretsLeft(t, [run], [req.code!], [req.waitCookie!.split("=")[1]!], cmd);
}

test.runIf(linux)("场景 160：核对式配对：窗口外拒绝、'不是'、两个申请都作废、超时都拿不到会话；'是我'拿到会话；数字和凭证不留痕；重启以后", async () => {
  const tray = new FakeTray();
  const other = new FakeTray();
  trays = [tray, other];
  // 超时要真等 2 分钟：另一台机器上同时跑
  const expiry = expiryOnOtherMachine(other);
  // 先挂上 catch，免得它先失败时成了没人接的 rejection；下面 await 它照样拿到失败
  expiry.catch(() => {});

  const run = await openRun(tray);
  const port = portOf(run);
  const codes: string[] = [];
  const tokens: string[] = [];
  const keep = (r: { code: string | null; waitCookie: string | null }) => {
    if (r.code) codes.push(r.code);
    if (r.waitCookie) tokens.push(r.waitCookie.split("=")[1]!);
  };

  // 窗口外的申请：403，不弹窗，不给 Cookie
  const outside = await pairPageRequest(port);
  expect(outside.status).toBe(403);
  expect(outside.setCookies).toEqual([]);

  // 打开（没有会话）：不带码的配对页地址
  const opened = await ask(run, { t: "open" }, "open.url");
  expect(opened.url).toBe(`http://127.0.0.1:${port}/pair`);
  const page = await fetch(opened.url);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<script src="/pair/pair.js"></script>');
  expect((await fetch(`http://127.0.0.1:${port}/pair/pair.js`)).status).toBe(200);

  // "不是"
  let from = run.messages.length;
  const no = await pairPageRequest(port);
  keep(no);
  expect(no.status).toBe(201);
  expect(no.setCookies[0]).toMatch(/^od_pair_wait=[A-Za-z0-9_-]{40,}; HttpOnly; SameSite=Strict; Path=\/pair\/requests; Max-Age=\d+$/);
  const c1 = await run.answerPairing(false, { from, requestId: no.requestId! });
  expect(c1.code).toBe(no.code);
  const rejected = await pairPageWait(port, no.requestId!, no.waitCookie);
  expect(rejected.state).toBe("rejected");
  expect(rejected.sessionCookie).toBeNull();
  // 窗口跟着关了
  expect((await pairPageRequest(port)).status).toBe(403);

  // 同一个窗口里两个申请
  from = run.messages.length;
  await ask(run, { t: "pairing" }, "pairing");
  const first = await pairPageRequest(port);
  keep(first);
  expect(first.status).toBe(201);
  const second = await pairPageRequest(port);
  keep(second);
  expect(second.status).toBe(409);
  expect(second.setCookies).toEqual([]);
  expect(await run.waitFor("pair.cancel", (m) => m.requestId === first.requestId, { from })).toEqual({ t: "pair.cancel", requestId: first.requestId, reason: "duplicate" });
  expect(run.of("pair.confirm").filter((m) => m.requestId === second.requestId)).toEqual([]);
  run.send({ t: "pair.answer", requestId: first.requestId!, ok: true });
  // 开一个新窗口当分界（stdin 按顺序处理：上面的回答已经处理过了）
  await ask(run, { t: "pairing" }, "pairing");
  const cancelled = await pairPagePoll(port, first.requestId!, first.waitCookie);
  expect(cancelled.state).toBe("cancelled");
  expect(cancelled.sessionCookie).toBeNull();

  // "是我"
  from = run.messages.length;
  const yes = await pairPageRequest(port);
  keep(yes);
  expect(yes.status).toBe(201);
  const c2 = await run.answerPairing(true, { from, requestId: yes.requestId! });
  expect(c2.code).toBe(yes.code);
  // 没带等待凭证、带别的申请的凭证：问不到
  expect((await pairPagePoll(port, yes.requestId!, null)).status).toBe(404);
  expect((await pairPagePoll(port, yes.requestId!, no.waitCookie)).status).toBe(404);
  const approved = await pairPageWait(port, yes.requestId!, yes.waitCookie);
  expect(approved.state).toBe("approved");
  const cookie = approved.sessionCookie!;
  expect(approved.setCookies.find((c) => c.startsWith("od_session="))).toMatch(/; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  tokens.push(cookie.split("=")[1]!);
  // 只能取一次
  expect((await pairPagePoll(port, yes.requestId!, yes.waitCookie)).status).toBe(404);
  const web = trayWebClient(port, cookie);
  expect((await web("GET", "/settings")).status).toBe(200);
  const paired = await run.waitFor("notify", (m) => m.title === "刚有一个浏览器完成了配对", { from });
  expect(paired.body).toContain("吊销");
  // 点这条气泡：去会话列表；直接"打开"：普通地址
  expect((await ask(run, { t: "open", notifyId: paired.id }, "open.url")).url).toBe(`http://127.0.0.1:${port}/#/settings/tokens`);
  expect((await ask(run, { t: "open" }, "open.url")).url).toBe(`http://127.0.0.1:${port}/`);
  expect(run.of("notify")).toHaveLength(1);

  // 托盘收到的数字就是页面上的（4 次申请成功了 3 次：窗口外、第二个申请没有数字）
  expect(run.of("pair.confirm").map((m) => m.code)).toEqual([no.code, first.code, yes.code]);
  const cmd = [cmdline(run.pid), ...run.childPids().map(cmdline), ...run.childPids().flatMap((p) => processChildren(p).map(cmdline))];
  run.send({ t: "shutdown", reason: "user" });
  expect((await run.waitExit()).code).toBe(0);

  // 重启以后：窗口、申请都不留；会话还在
  const again = await openRun(tray);
  const port2 = portOf(again);
  expect((await pairPagePoll(port2, yes.requestId!, yes.waitCookie)).status).toBe(404);
  expect((await pairPagePoll(port2, no.requestId!, no.waitCookie)).status).toBe(404);
  expect((await pairPageRequest(port2)).status).toBe(403);
  expect(again.of("pair.confirm")).toEqual([]);
  expect((await trayWebClient(port2, cookie)("GET", "/settings")).status).toBe(200);
  expect((await ask(again, { t: "open" }, "open.url")).url).toBe(`http://127.0.0.1:${port2}/`);
  cmd.push(cmdline(again.pid));
  again.closeStdin();
  expect((await again.waitExit()).code).toBe(0);

  expect(codes).toHaveLength(3);
  expectNoSecretsLeft(tray, [run, again], codes, tokens, cmd);
  await expiry;
}, PAIR_TTL_MS + 120_000);
