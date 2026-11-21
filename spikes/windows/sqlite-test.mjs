// SPDX-License-Identifier: GPL-3.0-or-later
// node:sqlite 在 Windows 上的验证（docs/spikes/windows.md 第 1 节）。在任意目录运行：node sqlite-test.mjs
// SQLite 编译时 DQS=0，字符串常量必须用单引号；这里用 § 占位、运行时换成单引号，是为了方便在 shell 里写文件。
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
const out = {}; const S = x => x.replaceAll("§", String.fromCharCode(39));
const base = join(process.cwd(), "sqlite", "数据目录 with space", process.version);
if (process.argv[2] !== "crash-child") { rmSync(base, { recursive: true, force: true }); mkdirSync(base, { recursive: true }); }
const file = join(base, "opendots.db");
if (process.argv[2] === "crash-child") {
  const db = new DatabaseSync(process.argv[3]);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  const ins = db.prepare("INSERT INTO t(v) VALUES (?)");
  for (let i = 0; i < 500; i++) { db.exec("BEGIN IMMEDIATE"); ins.run("c" + i); db.exec("COMMIT"); }
  db.exec("BEGIN IMMEDIATE"); for (let i = 0; i < 1000; i++) ins.run("u" + i);
  process.stdout.write("ready\n");
  setInterval(() => {}, 1000);
} else {
const db = new DatabaseSync(file);
out.node = process.version;
out.sqlite = db.prepare("select sqlite_version() v").get().v;
const opts = db.prepare("pragma compile_options").all().map(r => r.compile_options);
out.compile = opts.filter(o => /FTS|JSON|RTREE|THREADSAFE|DEFAULT_WAL|MATH/.test(o));
out.journal = db.prepare("pragma journal_mode=WAL").get().journal_mode;
db.exec("PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
out.walFiles = readdirSync(base);
db.exec(S(`CREATE TABLE ev (seq INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN (§a§,§b§)), payload TEXT NOT NULL) STRICT;
CREATE INDEX ev_stream ON ev(stream, seq);
CREATE TABLE rc (id TEXT PRIMARY KEY, st TEXT NOT NULL) STRICT;
CREATE TABLE pj (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;`));
try { db.prepare("insert into ev(stream,kind,payload) values (?,?,?)").run("s", "zzz", "{}"); out.checkEnforced = false; } catch (e) { out.checkEnforced = String(e.message).slice(0, 60); }
try { db.prepare("insert into ev(stream,kind,payload) values (?,?,?)").run("s", "a", 5); out.strictEnforced = false; } catch (e) { out.strictEnforced = String(e.message).slice(0, 60); }
out.returning = db.prepare("insert into ev(stream,kind,payload) values (?,?,?) returning seq").get("s", "a", JSON.stringify({ x: { y: 7 } })).seq;
out.json = db.prepare("select json_extract(payload, ?) j from ev where seq=?").get("$.x.y", out.returning).j;
db.exec(S(`CREATE VIRTUAL TABLE mem USING fts5(title, body, tokenize=§unicode61§);
CREATE VIRTUAL TABLE memtri USING fts5(body, tokenize=§trigram§);`));
const docs = ["Codex 沙箱里 .git 是只读的，平台代为提交", "Windows Job object kills the process tree", "额度受限时自动续跑，只续跑一次"];
for (const d of docs) { db.prepare("insert into mem(title, body) values (?,?)").run("t", d); db.prepare("insert into memtri(body) values (?)").run(d); }
const q = (sql, ...a) => { try { return db.prepare(sql).all(...a).length; } catch (e) { return "ERR " + e.message.slice(0, 50); } };
out.fts = {
  unicode61_en: q("select * from mem where mem match ?", "process"),
  unicode61_zh_word: q("select * from mem where mem match ?", "沙箱"),
  unicode61_zh_phrase: q("select * from mem where mem match ?", "\"代为提交\""),
  trigram_zh3: q("select * from memtri where memtri match ?", "只续跑"),
  trigram_zh2: q("select * from memtri where memtri match ?", "续跑"),
  trigram_like2: q("select * from memtri where body like ?", "%续跑%"),
  bm25: q("select bm25(mem) s from mem where mem match ? order by s", "Job OR 提交"),
  snippet: db.prepare("select snippet(memtri, 0, ?, ?, ?, 8) s from memtri where memtri match ?").get("[", "]", "…", "自动续跑")?.s,
};
const insEv = db.prepare("insert into ev(stream,kind,payload) values (?,?,?)");
const insRc = db.prepare("insert into rc(id,st) values (?,?)");
const upPj = db.prepare("insert into pj(id,payload) values (?,?) on conflict(id) do update set payload=excluded.payload");
const payload = JSON.stringify({ text: "x".repeat(600) });
function cmds(n, tag) { const t = performance.now(); for (let i = 0; i < n; i++) { db.exec("BEGIN IMMEDIATE"); insRc.run(tag + i, "pending"); insEv.run("agent:" + (i % 20), "a", payload); insEv.run("agent:" + (i % 20), "b", payload); upPj.run("p" + (i % 20), payload); db.prepare("update rc set st=? where id=?").run("ok", tag + i); db.exec("COMMIT"); } const ms = performance.now() - t; return { n, ms: Math.round(ms), perSec: Math.round(n / ms * 1000) }; }
out.perf_normal = cmds(5000, "n");
db.exec("PRAGMA synchronous=FULL");
out.perf_full = cmds(1000, "f");
db.exec("PRAGMA synchronous=NORMAL");
let t = performance.now(); db.exec("BEGIN"); for (let i = 0; i < 100000; i++) insEv.run("bulk:" + (i % 100), "a", payload); db.exec("COMMIT"); out.bulk100k_ms = Math.round(performance.now() - t);
t = performance.now(); const rows = db.prepare("select seq from ev where stream=? and seq>? order by seq limit 1000").all("bulk:7", 0); out.readStream_ms = +(performance.now() - t).toFixed(2); out.readRows = rows.length;
out.dbSizeMB = +(db.prepare("select page_count*page_size b from pragma_page_count(), pragma_page_size()").get().b / 1048576).toFixed(1);
const ro = new DatabaseSync(file, { readOnly: true });
db.exec("BEGIN IMMEDIATE"); insEv.run("snap", "a", "{}");
out.readerDuringWrite = ro.prepare("select count(*) c from ev where stream=?").get("snap").c;
db.exec("COMMIT"); out.readerAfterCommit = ro.prepare("select count(*) c from ev where stream=?").get("snap").c; ro.close();
const cf = join(base, "crash.db"); const cdb = new DatabaseSync(cf); cdb.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(v TEXT) STRICT;"); cdb.close();
const child = spawn(process.execPath, [process.argv[1], "crash-child", cf], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise(r => child.stdout.on("data", d => { if (String(d).includes("ready")) r(); }));
child.kill(); await new Promise(r => child.on("exit", r));
const after = new DatabaseSync(cf);
out.crash = { committed: after.prepare("select count(*) c from t where v like ?").get("c%").c, uncommitted: after.prepare("select count(*) c from t where v like ?").get("u%").c, integrity: after.prepare("pragma integrity_check").get().integrity_check };
after.close();
db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
console.log(JSON.stringify(out, null, 1));
}
