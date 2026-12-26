// SPDX-License-Identifier: GPL-3.0-or-later
// 从仓库根运行 node packages/server/scripts/command-bus-bench.mjs [--orders 10000] [--commands 100]
// 多轮对照用 --prepare A 建库，再用相同 TMPDIR、--orders 和 --from A 各跑一轮。每轮只写临时副本。
import assert from "node:assert/strict";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { decide } from "@opendots/core";
import { CommandBus } from "../src/bus/command-bus.ts";
import { openDatabase } from "../src/db/database.ts";
import { appendEvent } from "../src/store/event-log.ts";
import { fx } from "../src/store/fixtures.ts";
import { Projector, rebuildProjections } from "../src/store/projector.ts";
import { SqliteStore } from "../src/store/sqlite-store.ts";

const { values } = parseArgs({ options: {
  orders: { type: "string", default: "10000" },
  commands: { type: "string", default: "100" },
  prepare: { type: "string" },
  from: { type: "string" },
} });
const orders = Number(values.orders);
const commands = Number(values.commands);
assert(Number.isSafeInteger(orders) && orders >= 0 && orders <= 100000);
assert(Number.isSafeInteger(commands) && commands >= 1 && commands <= 10000);
assert(values.prepare === undefined || values.from === undefined);
const label = values.prepare ?? values.from;
if (label !== undefined) assert.match(label, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/);
const now = "2026-11-15T00:00:00.000Z";
const ms = (n) => Number(n.toFixed(3));

// 最近秩分位数；一条命令时后续提交为空，明确返回 null 而不是 NaN/Infinity。
function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p) => sorted.length ? ms(sorted[Math.ceil(sorted.length * p) - 1]) : null;
  return {
    count: samples.length,
    totalMs: ms(samples.reduce((a, b) => a + b, 0)),
    minMs: sorted.length ? ms(sorted[0]) : null,
    p50Ms: percentile(0.5), p90Ms: percentile(0.9), p99Ms: percentile(0.99),
    maxMs: sorted.length ? ms(sorted[sorted.length - 1]) : null,
  };
}

// 只在整批计时区间外 stat。物理文件长度不等于当前有效帧数，也不能证明发生过 checkpoint。
function walFileSize(db) {
  try {
    return { exists: true, bytes: statSync(db.file + "-wal").size };
  } catch (err) {
    if (err.code === "ENOENT") return { exists: false, bytes: null };
    throw err;
  }
}

function seed(db) {
  const projector = new Projector(db);
  db.tx(() => {
    for (let i = 0; i < orders; i++) {
      const payload = fx.workOrder({ id: "wo_" + i, dotId: "dot_" + (i % 8), title: "离线样例 " + i, status: "completed" });
      projector.apply(appendEvent(db, {
        body: { type: "work_order.updated", payload }, commandId: "cmd_" + i, eventId: "evt_" + i, occurredAt: now,
      }));
    }
  });
  assert.equal(rebuildProjections(db), orders);
}

async function measure(db) {
  const store = new SqliteStore(db);
  const journalMode = db.get("PRAGMA journal_mode").journal_mode;
  const synchronous = db.get("PRAGMA synchronous").synchronous;
  assert.equal(journalMode, "wal");
  assert.equal(synchronous, 2); // FULL
  assert.equal(store.count("workOrders", {}), orders);
  assert.equal(db.get("SELECT count(*) n FROM events").n, orders);
  assert.equal(db.get("SELECT count(*) n FROM command_receipts").n, 0);
  assert.equal(db.inTransaction, false);

  // 全部是只读查询；不调用 wal_checkpoint，不改变 PRAGMA 或计时中途的 checkpoint 行为。
  const environment = {
    nodeVersion: process.version,
    sqliteVersion: db.get("SELECT sqlite_version() AS version").version,
    platform: process.platform,
    arch: process.arch,
    pragmas: {
      journalMode, synchronous,
      pageSizeBytes: db.get("PRAGMA page_size").page_size,
      walAutoCheckpointPages: db.get("PRAGMA wal_autocheckpoint").wal_autocheckpoint,
      busyTimeoutMs: db.get("PRAGMA busy_timeout").timeout,
    },
  };

  const inputs = Array.from({ length: commands }, (_, i) => ({
    commandId: "measure-" + i, actor: "user", issuedAt: now,
    body: { type: i % 2 ? "platform.resume" : "platform.pause", payload: { via: "web" } },
  }));
  // 只统计这次突发提交中的物理事务，排除建库、迁移和重放。嵌套 SAVEPOINT 不算 COMMIT。
  const commitMs = [];
  const transactions = [], decisionExecutionMs = [], listenerMs = [], notificationMs = [];
  const notificationFinishedAt = [];
  const exec = db.raw.exec.bind(db.raw);
  db.raw.exec = (sql) => {
    if (/^BEGIN IMMEDIATE\b/i.test(sql)) {
      const start = performance.now();
      const result = exec(sql);
      transactions.push({ beginStartedAt: start, beginFinishedAt: performance.now() });
      return result;
    }
    if (!/^COMMIT\b/i.test(sql)) return exec(sql);
    const start = performance.now();
    const result = exec(sql);
    const end = performance.now();
    commitMs.push(ms(end - start));
    const transaction = transactions[transactions.length - 1];
    transaction.commitStartedAt = start;
    transaction.commitFinishedAt = end;
    return result;
  };
  const submitted = [], decisions = [], published = [], committed = [], resolved = [];
  let id = 0;
  const bus = new CommandBus({
    db, store, ids: { newId: (kind) => kind + "-" + (++id) },
    clock: { now: () => now, nowMs: () => Date.parse(now) },
    decide(view, cmd, ctx) {
      decisions.push({ at: performance.now(), commandId: cmd.commandId });
      const start = performance.now();
      try {
        return decide(view, cmd, ctx);
      } finally {
        decisionExecutionMs.push(performance.now() - start);
      }
    },
    onCommitted(info) {
      const start = performance.now();
      committed.push({ at: start, info, inTx: db.inTransaction, receipt: store.receipt(info.commandId) });
      const end = performance.now();
      notificationMs.push(end - start);
      notificationFinishedAt.push(end);
    },
  });
  // 记录真实监听器此时能读到的状态，避免恢复命令提前覆盖上一条暂停。
  bus.subscribe((event) => {
    const start = performance.now();
    published.push({
      at: start, event, inTx: db.inTransaction, commits: commitMs.length,
      last: store.lastSequence(), paused: store.platformState("paused"),
    });
    listenerMs.push(performance.now() - start);
  });

  // 连续重排的 setImmediate 观察事件循环让出机会。最后一段只计到全部回执返回。
  const tickMs = [];
  let ticks = 0, maxTickMs = 0, firstImmediateMs, finished;
  const walBeforeBurst = walFileSize(db);
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  let previous = start;
  const observed = new Promise((resolve) => {
    function tick() {
      const at = performance.now();
      firstImmediateMs ??= ms(at - start);
      const gap = ms((finished ?? at) - previous);
      previous = at;
      ticks++;
      maxTickMs = Math.max(maxTickMs, gap);
      if (tickMs.length < 128) tickMs.push(gap);
      if (finished === undefined) setImmediate(tick);
      else resolve();
    }
    setImmediate(tick);
  });
  await Promise.all(inputs.map((cmd) => {
    submitted.push(performance.now());
    return bus.submit(cmd).then((outcome) => resolved.push({ at: performance.now(), outcome }));
  }));
  finished = performance.now();
  const totalMs = ms(finished - start);
  const cpu = process.cpuUsage(cpuStart);
  await observed;
  await bus.idle();
  const walAfterBurst = walFileSize(db);

  // 全部核对放在计时区间外。提交回调、事件发布和调用方收到回执是三个不同的观察点。
  assert.equal(commitMs.length, commands);
  for (const rows of [transactions, decisionExecutionMs, listenerMs, notificationMs, notificationFinishedAt]) {
    assert.equal(rows.length, commands);
  }
  const events = store.eventsAfter(orders, commands + 1);
  for (const rows of [decisions, published, committed, resolved, events]) assert.equal(rows.length, commands);
  assert.equal(db.get("SELECT count(*) n FROM command_receipts").n, commands);
  for (const [i, cmd] of inputs.entries()) {
    const { commandId, body } = cmd;
    const event = events[i], { receipt } = committed[i], { outcome } = resolved[i];
    assert.equal(decisions[i].commandId, commandId);
    assert.equal(event.commandId, commandId);
    assert.equal(event.sequence, orders + i + 1);
    assert.equal(event.body.type, i % 2 ? "platform.resumed" : "platform.paused");
    assert.deepEqual(published[i].event, event);
    assert.equal(published[i].inTx, false);
    assert.equal(published[i].commits, i + 1);
    assert.equal(published[i].last, event.sequence);
    assert.deepEqual(published[i].paused, i % 2 ? null : event.body.payload);
    assert.equal(committed[i].inTx, false);
    assert.equal(committed[i].info.commandId, commandId);
    assert.deepEqual(committed[i].info.events, [event]);
    assert.deepEqual(receipt, store.receipt(commandId));
    assert.equal(receipt.commandType, body.type);
    assert.equal(receipt.status, "accepted");
    assert.equal(receipt.resultSequence, event.sequence);
    assert.equal(outcome.commandId, commandId);
    assert.equal(outcome.status, "accepted");
    assert.equal(outcome.duplicate, false);
    assert.equal(outcome.sequence, event.sequence);
    assert(submitted[i] <= decisions[i].at && decisions[i].at <= published[i].at &&
      published[i].at <= committed[i].at && committed[i].at <= resolved[i].at);
    const transaction = transactions[i];
    assert(submitted[i] <= transaction.beginStartedAt &&
      transaction.beginStartedAt <= transaction.beginFinishedAt &&
      transaction.beginFinishedAt <= decisions[i].at &&
      decisions[i].at <= transaction.commitStartedAt &&
      transaction.commitStartedAt <= transaction.commitFinishedAt &&
      transaction.commitFinishedAt <= published[i].at);
    assert(committed[i].at <= notificationFinishedAt[i] && notificationFinishedAt[i] <= resolved[i].at);
    if (i > 0) assert(transactions[i - 1].commitFinishedAt <= transaction.beginStartedAt);
  }
  const elapsed = (rows) => rows.map((row, i) => ms(row.at - submitted[i]));
  const decideMs = elapsed(decisions);
  const thenMs = elapsed(resolved);
  const beginMs = transactions.map((t) => t.beginFinishedAt - t.beginStartedAt);
  // 包含回执读取、decide、事件校验/序列化和 SQL；decisionExecutionMs 是其中的子区间。
  const transactionBodyMs = transactions.map((t) => t.commitStartedAt - t.beginFinishedAt);
  const commitRawMs = transactions.map((t) => t.commitFinishedAt - t.commitStartedAt);
  // 包含提交后同步回调、下一条校验及可能的事件循环让出；不是纯调度等待。
  const betweenTransactionsMs = transactions.slice(1).map((t, i) => t.beginStartedAt - transactions[i].commitFinishedAt);
  const beforeFirstTransactionMs = transactions[0].beginStartedAt - start;
  const afterLastCommitMs = finished - transactions[transactions.length - 1].commitFinishedAt;
  const sum = (samples) => samples.reduce((a, b) => a + b, 0);
  const accountedMs = beforeFirstTransactionMs + sum(beginMs) + sum(transactionBodyMs) + sum(commitRawMs) +
    sum(betweenTransactionsMs) + afterLastCommitMs;
  // 六个互不重叠区间覆盖原 totalMs 的窗口，未计 close/临时目录清理。
  assert(Math.abs(accountedMs - (finished - start)) < 0.001);
  const commitToPublishedMs = published.map((row, i) => row.at - transactions[i].commitFinishedAt);
  const commitToNotifiedMs = committed.map((row, i) => row.at - transactions[i].commitFinishedAt);
  const commitToResolvedMs = resolved.map((row, i) => row.at - transactions[i].commitFinishedAt);
  const notificationToResolvedMs = resolved.map((row, i) => row.at - notificationFinishedAt[i]);
  return {
    orders, commands, journalMode, synchronous, totalMs, firstThenMs: thenMs[0],
    firstImmediateMs, ticks, maxTickMs, tickMs,
    cpuMs: ms((cpu.user + cpu.system) / 1000),
    commits: commitMs.length, commitTotalMs: ms(commitMs.reduce((a, b) => a + b, 0)), commitMs,
    maxWait: Math.max(...decideMs), decideMs, committedMs: elapsed(committed), thenMs,
    diagnostics: {
      version: 1,
      // 仅供离线系统调用跟踪对齐；耗时计算始终使用单调时钟。
      startUnixMs: performance.timeOrigin + start,
      environment,
      wal: { beforeBurst: walBeforeBurst, afterBurst: walAfterBurst, sampledOutsideTimedRegion: true },
      // 保留原 commitMs 的舍入方式；所有分位数使用最近秩，空样本的分位数为 null。
      commit: { all: summarize(commitMs), firstMs: commitMs[0], subsequent: summarize(commitMs.slice(1)) },
      phases: {
        beforeFirstTransactionMs: ms(beforeFirstTransactionMs),
        begin: summarize(beginMs), transactionBody: summarize(transactionBodyMs), commit: summarize(commitRawMs),
        betweenTransactions: summarize(betweenTransactionsMs), afterLastCommitMs: ms(afterLastCommitMs),
        accountedMs: ms(accountedMs), unaccountedMs: ms((finished - start) - accountedMs),
      },
      // 子区间和累计延迟与 phases 重叠，不可再次相加。原 decideMs 仍是提交到决策开始。
      observations: {
        decisionExecution: summarize(decisionExecutionMs), listener: summarize(listenerMs), notification: summarize(notificationMs),
        submitToDecision: summarize(decideMs), commitToPublished: summarize(commitToPublishedMs),
        commitToNotified: summarize(commitToNotifiedMs), commitToResolved: summarize(commitToResolvedMs),
        notificationToResolved: summarize(notificationToResolvedMs),
      },
      perCommand: {
        commitStartMs: transactions.map(t => ms(t.commitStartedAt - start)),
        beginMs: beginMs.map(ms), transactionBodyMs: transactionBodyMs.map(ms),
        decisionExecutionMs: decisionExecutionMs.map(ms), listenerMs: listenerMs.map(ms), notificationMs: notificationMs.map(ms),
        commitToPublishedMs: commitToPublishedMs.map(ms), commitToNotifiedMs: commitToNotifiedMs.map(ms),
        commitToResolvedMs: commitToResolvedMs.map(ms), notificationToResolvedMs: notificationToResolvedMs.map(ms),
        betweenTransactionsMs: betweenTransactionsMs.map(ms),
      },
    },
  };
}

const fixture = join(tmpdir(), "opendots-bus-" + label);
const marker = "command-bus-bench-v1 " + orders;
if (values.prepare) {
  mkdirSync(fixture, { mode: 0o700 });
  const db = openDatabase(join(fixture, "fixture.db"));
  try { seed(db); } finally { db.close(); }
  writeFileSync(join(fixture, "ready"), marker, { flag: "wx" });
  console.log(JSON.stringify({ prepared: label, orders }));
} else {
  const scratch = mkdtempSync(join(tmpdir(), "opendots-bus-run-"));
  try {
    const file = join(scratch, "run.db");
    if (values.from) {
      assert(lstatSync(fixture).isDirectory());
      assert(lstatSync(join(fixture, "ready")).isFile());
      assert.equal(readFileSync(join(fixture, "ready"), "utf8"), marker);
      const source = join(fixture, "fixture.db");
      assert(lstatSync(source).isFile());
      copyFileSync(source, file);
    }
    const db = openDatabase(file);
    try {
      if (!values.from) seed(db);
      console.log(JSON.stringify(await measure(db)));
    } finally { db.close(); }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
