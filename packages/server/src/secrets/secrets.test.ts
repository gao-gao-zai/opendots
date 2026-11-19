// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, EventBody, IdKind } from "@opendots/contracts";
import type { DecideOutput } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { decryptValue, encryptValue, loadOrCreateMasterKey } from "./crypto.ts";
import { USER_MESSAGE_TRUNCATED_SUFFIX, clipUserMessage } from "../dot/compaction/prepare.ts";
import { purgeLeak } from "./purge.ts";
import { createRedactor, redactEvent, SECRET_MIN_LENGTH } from "./redact.ts";
import { FileSecretVault } from "./vault.ts";

const T = "2026-11-15T00:00:00.000Z";
const dirs: string[] = [];
const dbs: Db[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "opendots-sec-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function db(): Db {
  const d = openDatabase(":memory:");
  dbs.push(d);
  return d;
}

/** 直接写事件并投影（不经过总线）。 */
function emitter(d: Db) {
  const p = new Projector(d);
  let n = 0;
  return (...bodies: EventBody[]) =>
    d.tx(() => {
      for (const body of bodies) p.apply(appendEvent(d, { eventId: `evt_${++n}`, body, commandId: null, occurredAt: T }));
    });
}

describe("主密钥和加解密", () => {
  it("没有就创建 32 字节、权限 0600 的主密钥，之后复用", () => {
    const file = join(tmp(), "keys", "master.key");
    const k1 = loadOrCreateMasterKey(file);
    expect(k1.length).toBe(32);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(loadOrCreateMasterKey(file).equals(k1)).toBe(true);
  });

  it("长度不对报错", () => {
    const file = join(tmp(), "bad.key");
    writeFileSync(file, Buffer.alloc(7));
    expect(() => loadOrCreateMasterKey(file)).toThrow(/长度不对/);
  });

  it("XChaCha20-Poly1305（D-114）：24 字节随机数，密文带 16 字节标签；改动密文、随机数或换主密钥都解不开", () => {
    const key = Buffer.alloc(32, 1);
    const { ciphertext, nonce } = encryptValue(key, "sk-测试-value");
    expect(Buffer.from(nonce, "base64").length).toBe(24);
    expect(Buffer.from(ciphertext, "base64").length).toBe(Buffer.byteLength("sk-测试-value") + 16);
    expect(decryptValue(key, ciphertext, nonce)).toBe("sk-测试-value");
    const bad = Buffer.from(ciphertext, "base64");
    bad[0] = bad[0]! ^ 1;
    expect(() => decryptValue(key, bad, nonce)).toThrow();
    expect(() => decryptValue(Buffer.alloc(32, 2), ciphertext, nonce)).toThrow();
    const badNonce = Buffer.from(nonce, "base64");
    badNonce[0] = badNonce[0]! ^ 1;
    expect(() => decryptValue(key, ciphertext, badNonce)).toThrow();
    // 旧格式的 12 字节随机数直接拒绝
    expect(() => decryptValue(key, ciphertext, Buffer.alloc(12))).toThrow("随机数长度不对");
    // 每次随机数不同
    expect(encryptValue(key, "x").nonce).not.toBe(encryptValue(key, "x").nonce);
  });
});

describe("脱敏", () => {
  const values = [
    { name: "OPENAI", value: "sk-abcdef123456" },
    { name: "SHORT", value: "abc" },
    { name: "INNER", value: "secret" },
    { name: "DUP", value: "sk-abcdef123456" },
  ];

  it("深度替换所有字符串，长的优先，占位符不会被再次替换，少于 4 字符的忽略", () => {
    const body: EventBody = {
      type: "notification.updated",
      payload: fx.notification({ title: "key sk-abcdef123456 and secret", body: "abc abc" }),
    };
    const out = redactEvent(body, values);
    expect(out.payload).toMatchObject({ title: "key ‹secret:OPENAI› and ‹secret:INNER›", body: "abc abc" });
    expect(body.payload).toMatchObject({ title: "key sk-abcdef123456 and secret" });
  });

  it("嵌套对象和数组里的字符串也替换；键不动；没变化时返回原对象", () => {
    const msg: EventBody = {
      type: "dot.message.appended",
      payload: fx.dotMessage({ message: { role: "user", content: [{ type: "text", text: "use sk-abcdef123456" }], meta: { "sk-abcdef123456": 1 } } }),
    };
    const out = redactEvent(msg, values);
    expect((out.payload as { message: unknown }).message).toEqual({
      role: "user",
      content: [{ type: "text", text: "use ‹secret:OPENAI›" }],
      meta: { "sk-abcdef123456": 1 },
    });
    const clean: EventBody = { type: "notification.updated", payload: fx.notification() };
    expect(redactEvent(clean, values)).toBe(clean);
    expect(redactEvent(clean, [])).toBe(clean);
  });

  it("不动 secret.updated", () => {
    const b: EventBody = { type: "secret.updated", payload: { name: "secret", deleted: false, ciphertext: "secret==", nonce: "secret" } };
    expect(redactEvent(b, values)).toBe(b);
  });

  it("正则特殊字符按字面匹配", () => {
    const r = createRedactor([{ name: "R", value: "a.b*c(d)" }]);
    expect(r.text("xa.b*c(d)y aXbbc(d)")).toBe("x‹secret:R›y aXbbc(d)");
    expect(r.size).toBe(1);
  });

  it("里程碑 5：平台令牌 odt_、ods_ 按模式认（43 个 base64url 字符），没有已知的值也替换（m5-spec 5.8）", () => {
    const tail = "Ab0_-".repeat(8) + "xyz"; // 43 个字符
    expect(tail).toHaveLength(43);
    const odt = `odt_${tail}`;
    const ods = `ods_${tail}`;
    const empty = createRedactor([]);
    expect(empty.size).toBe(0);
    expect(empty.text(`Bearer ${odt}\n?ticket=${ods}&x=1`)).toBe("Bearer ‹secret:api-token›\n?ticket=‹secret:api-token›&x=1");
    // 长度不对、后面还挨着 base64url 字符、前缀不对的不动；前面挨着的照样换（审查 D-HTTP-3：%20、\u0020 都以字母数字结尾）
    for (const s of [`odt_${tail.slice(1)}`, `odt_${tail}A`, `odx_${tail}`]) expect(empty.text(s)).toBe(s);
    expect(empty.text(`xodt_${tail}`)).toBe("x‹secret:api-token›");
    // 和已知的值一起：值照常替换，令牌另外替换
    const r = createRedactor([{ name: "OPENAI", value: "sk-abcdef123456" }]);
    expect(r.text(`sk-abcdef123456 ${odt}`)).toBe("‹secret:OPENAI› ‹secret:api-token›");
    // 事件里的也替换（深度遍历）；没有令牌的原样返回
    const body: EventBody = { type: "notification.updated", payload: fx.notification({ body: `贴了 ${odt}` }) };
    expect(redactEvent(body, []).payload).toMatchObject({ body: "贴了 ‹secret:api-token›" });
    const clean: EventBody = { type: "notification.updated", payload: fx.notification() };
    expect(redactEvent(clean, [])).toBe(clean);
  });
});

describe("脱敏：截断说明前面的半截值（clippedSuffixes，审查 leak-seed-clip-partial-value）", () => {
  const SUF = USER_MESSAGE_TRUNCATED_SUFFIX;
  it("说明紧挨着的前面是某个值的开头一段（至少 4 个字）：换成占位符；没给说明、不挨着、太短的不动", () => {
    const r = createRedactor([{ name: "PW", value: "hunter2$Tr0ub4dor&3-correct!horse#battery" }], { clippedSuffixes: [SUF] });
    expect(r.text(`前面 hunter2$Tr0ub4dor&${SUF}`)).toBe(`前面 ‹secret:PW›${SUF}`);
    // 整个值照常替换；值的开头不挨着说明的不动
    expect(r.text(`a hunter2$Tr0ub4dor&3-correct!horse#battery b hunter2$ c${SUF}`)).toBe(`a ‹secret:PW› b hunter2$ c${SUF}`);
    // 太短（少于 SECRET_MIN_LENGTH）的不动
    expect(r.text(`x hun${SUF}`)).toBe(`x hun${SUF}`);
    expect("hunt".length).toBe(SECRET_MIN_LENGTH);
    expect(r.text(`x hunt${SUF}`)).toBe(`x ‹secret:PW›${SUF}`);
    // 不给 clippedSuffixes 的（入库前的脱敏）不认半截
    expect(createRedactor([{ name: "PW", value: "hunter2$Tr0ub4dor&3-correct!horse#battery" }]).text(`前面 hunter2$Tr0ub4dor&${SUF}`)).toBe(`前面 hunter2$Tr0ub4dor&${SUF}`);
  });

  it("几个值都对得上时取最长的一段；一段文字里几处说明各自处理", () => {
    const r = createRedactor(
      [
        { name: "A", value: "abcdefgh-1" },
        { name: "B", value: "cdefgh-2222" },
      ],
      { clippedSuffixes: [SUF] },
    );
    expect(r.text(`1 abcdefgh${SUF}\n2 zzcdefg${SUF}\n3 none${SUF}`)).toBe(`1 ‹secret:A›${SUF}\n2 zz‹secret:B›${SUF}\n3 none${SUF}`);
  });

  it("审查的例子：带符号的密码、助记词、跨行的 PEM 截在 2000 字处，清除时都不留半截", () => {
    const pw = "hunter2$Tr0ub4dor&3-correct!horse#battery";
    const mnemonic = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    const pem = `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(2)}\n${"Bk0wggSjAgEAAoIBAQC7VJTUt9Us8cKj".repeat(2)}\n-----END PRIVATE KEY-----`;
    const cases = [
      { value: pw, text: `${"x".repeat(1975)} ${pw} tail` },
      { value: mnemonic, text: `${"字".repeat(1960)}${mnemonic}` },
      { value: pem, text: `${"字".repeat(1900)}${pem}` },
      { value: "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ", text: `${"x".repeat(1790)}sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ${"y".repeat(400)}` },
    ];
    for (const c of cases) {
      const seed = clipUserMessage(c.text);
      const r = createRedactor([{ name: "leaked", value: c.value }], { clippedSuffixes: [SUF] });
      const after = r.text(seed);
      for (let k = SECRET_MIN_LENGTH; k < c.value.length; k++) {
        const head = seed.slice(0, seed.length - SUF.length);
        if (head.endsWith(c.value.slice(0, k))) expect(after, c.value).not.toContain(`${c.value.slice(0, k)}${SUF}`);
      }
      expect(after.endsWith(SUF)).toBe(true);
    }
  });
});

describe("FileSecretVault", () => {
  function setup() {
    const d = db();
    const dir = tmp();
    const store = new SqliteStore(d);
    let n = 0;
    const ids = { newId: (k: IdKind) => `${k}_${++n}` };
    let pending: EventBody[] = [];
    const bus = new CommandBus({
      db: d,
      store,
      decide: (): DecideOutput => ({ events: pending, effects: [], cancelEffectIds: [], stopRequestedEffectIds: [], result: null }),
      clock: { now: () => T, nowMs: () => 0 },
      ids,
      redact: (b) => vault.redact(b),
      logger: { error: () => {} },
    });
    const vault = new FileSecretVault({ keyFile: join(dir, "master.key"), db: d, feed: bus });
    const submit = (events: EventBody[]) => {
      pending = events;
      const c: Command = { commandId: `c${++n}`, actor: "user", issuedAt: T, body: { type: "notification.read", payload: { notificationId: "x" } } };
      return bus.submit(c);
    };
    const put = (name: string, value: string) => {
      const e = vault.encrypt(value);
      return submit([{ type: "secret.updated", payload: { name, deleted: false, ...e } }]);
    };
    return { d, dir, store, vault, submit, put };
  }

  it("reveal / values 从 secrets 表解密；收到 secret.updated 后缓存刷新", async () => {
    const { vault, put, submit, store } = setup();
    expect(vault.values()).toEqual([]);
    expect(vault.reveal("K")).toBeNull();
    await put("K", "sk-live-0001");
    expect(vault.reveal("K")).toBe("sk-live-0001");
    expect(vault.values()).toEqual([{ name: "K", value: "sk-live-0001" }]);
    // 通过总线入库时脱敏
    await submit([{ type: "notification.updated", payload: fx.notification({ body: "token sk-live-0001" }) }]);
    expect(store.get("notifications", "ntf_1")?.body).toBe("token ‹secret:K›");
    await put("K", "sk-live-0002");
    expect(vault.values()).toEqual([{ name: "K", value: "sk-live-0002" }]);
    await submit([{ type: "secret.updated", payload: { name: "K", deleted: true, ciphertext: null, nonce: null } }]);
    expect(vault.values()).toEqual([]);
    expect(vault.reveal("K")).toBeNull();
  });

  it("没有订阅事件流时每次重新读表；主密钥换了 reveal 报错、values 跳过", async () => {
    const { d, dir, put } = setup();
    await put("K", "sk-live-0001");
    const plain = new FileSecretVault({ keyFile: join(dir, "master.key"), db: d });
    expect(plain.values()).toEqual([{ name: "K", value: "sk-live-0001" }]);
    const warns: unknown[] = [];
    const other = new FileSecretVault({ keyFile: join(dir, "other.key"), db: d, logger: { warn: (m) => warns.push(m) } });
    expect(() => other.reveal("K")).toThrow(/解密失败/);
    expect(other.values()).toEqual([]);
    expect(warns.length).toBe(1);
  });
});

describe("purgeLeak", () => {
  it("改写事件、读模型（含索引列）、设置、动作、回执和文本文件；secret.updated 不动", () => {
    const d = db();
    const dir = tmp();
    const vault = new FileSecretVault({ keyFile: join(dir, "master.key"), db: d });
    const emit = emitter(d);
    const enc = vault.encrypt("sk-live-AAAA");
    emit({ type: "secret.updated", payload: { name: "OPENAI", deleted: false, ...enc } });
    emit(
      { type: "notification.updated", payload: fx.notification({ body: "leaked sk-live-AAAA" }) },
      { type: "dot.message.appended", payload: fx.dotMessage({ message: { content: "old-key-ZZZZ here" } }) },
      { type: "process.updated", payload: fx.process({ commandLine: "run --key sk-live-AAAA" }) },
      { type: "notification.updated", payload: fx.notification({ id: "ntf_clean" }) },
    );
    d.run(
      "INSERT INTO effects (effect_id, command_id, queue_key, effect_type, payload_json, status, available_at, created_at, updated_at) VALUES ('eff_1', 'c', 'agent:ag_1', 'agent.send', ?, 'pending', ?, ?, ?)",
      JSON.stringify({ agentId: "ag_1", turnId: "t", text: "key is old-key-ZZZZ", outboxIds: [] }),
      T,
      T,
      T,
    );
    d.run(
      "INSERT INTO command_receipts (command_id, command_type, status, result_sequence, result_json, error, accepted_at) VALUES ('c9', 'x', 'rejected', NULL, NULL, ?, ?)",
      JSON.stringify({ code: "rejected", message: "bad sk-live-AAAA" }),
      T,
    );
    const outputs = join(dir, "outputs");
    const reports = join(dir, "reports");
    mkdirSync(join(outputs, "ag_1"), { recursive: true });
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(outputs, "ag_1", "itm_1.log"), "line1\nexport KEY=sk-live-AAAA\n");
    writeFileSync(join(outputs, "clean.log"), "nothing here");
    writeFileSync(join(outputs, "bin.dat"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("sk-live-AAAA")]));
    writeFileSync(join(reports, "r.md"), "report: old-key-ZZZZ");

    const report = purgeLeak(d, vault, { outputsDir: outputs, reportsDir: join(dir, "reports") }, {
      values: ["old-key-ZZZZ", "ab"],
      secretNames: ["OPENAI", "MISSING"],
    });
    expect(report).toEqual({ secretNames: ["OPENAI"], valueCount: 2, rewrittenEvents: 3, rewrittenFiles: 2 });

    const store = new SqliteStore(d);
    expect(store.get("notifications", "ntf_1")?.body).toBe("leaked ‹secret:OPENAI›");
    expect(store.get("dotMessages", "dss_1:0")?.message).toEqual({ content: "‹secret:leaked› here" });
    expect(store.get("processes", "prc_1")?.commandLine).toBe("run --key ‹secret:OPENAI›");
    expect(d.get("SELECT command_line FROM processes")).toEqual({ command_line: "run --key ‹secret:OPENAI›" });
    const evs = store.eventsAfter(0, 100);
    expect(JSON.stringify(evs)).not.toMatch(/sk-live-AAAA|old-key-ZZZZ/);
    expect(evs[0]!.body).toEqual({ type: "secret.updated", payload: { name: "OPENAI", deleted: false, ...enc } });
    expect(store.effect("eff_1")?.body.payload).toMatchObject({ text: "key is ‹secret:leaked›" });
    expect(JSON.parse(store.receipt("c9")!.error!)).toEqual({ code: "rejected", message: "bad ‹secret:OPENAI›" });
    expect(readFileSync(join(outputs, "ag_1", "itm_1.log"), "utf8")).toBe("line1\nexport KEY=‹secret:OPENAI›\n");
    expect(readFileSync(join(reports, "r.md"), "utf8")).toBe("report: ‹secret:leaked›");
    expect(readFileSync(join(outputs, "bin.dat")).includes(Buffer.from("sk-live-AAAA"))).toBe(true);
    // 密钥本身还在
    expect(vault.reveal("OPENAI")).toBe("sk-live-AAAA");
  });

  it("Dot 消息的状态板快照（board_json）也改写：泄露的值只在快照里时同样能找到", () => {
    const d = db();
    const dir = tmp();
    const vault = new FileSecretVault({ keyFile: join(dir, "k"), db: d });
    const emit = emitter(d);
    const board = {
      at: T,
      workOrders: {
        wo_1: {
          status: "working" as const,
          title: "换掉 tok-board-QQQQ",
          progress: "旧值 tok-board-QQQQ 已作废",
          inputRequired: null,
          blocked: false,
          blockedReason: null,
          toDotId: null,
          steps: {},
        },
      },
      agents: {},
      dots: {},
      infoTasks: {},
      requests: {},
    };
    emit({ type: "dot.message.appended", payload: fx.dotMessage({ board }) });
    emit({ type: "dot.message.appended", payload: fx.dotMessage({ ordinal: 1, board: null }) });
    const paths = { outputsDir: join(dir, "none"), reportsDir: join(dir, "none2") };
    expect(purgeLeak(d, vault, paths, { values: ["tok-board-QQQQ"], secretNames: [] })).toMatchObject({ rewrittenEvents: 1 });
    const store = new SqliteStore(d);
    expect(store.get("dotMessages", "dss_1:0")?.board?.workOrders.wo_1).toMatchObject({
      title: "换掉 ‹secret:leaked›",
      progress: "旧值 ‹secret:leaked› 已作废",
    });
    expect(store.get("dotMessages", "dss_1:1")?.board).toBeNull();
    expect(String(d.get<{ b: string }>("SELECT group_concat(board_json) AS b FROM dot_messages")?.b)).not.toContain("tok-board-QQQQ");
  });

  it("压缩种子里被截成半截的值（只有前半截、后面是截断说明）：事件和 Dot 消息里都换成占位符（审查 leak-seed-clip-partial-value）", () => {
    const d = db();
    const dir = tmp();
    const vault = new FileSecretVault({ keyFile: join(dir, "k"), db: d });
    const emit = emitter(d);
    const V = "pa ss$word-with spaces!";
    const seed = `<<od:abcd2345:item source=user kind=earlier_user_message>>\n${"字".repeat(10)} pa ss$wo${USER_MESSAGE_TRUNCATED_SUFFIX}`;
    emit({ type: "dot.message.appended", payload: fx.dotMessage({ message: { content: seed } }) });
    emit({ type: "dot.message.appended", payload: fx.dotMessage({ ordinal: 1, message: { content: `别的 pa${USER_MESSAGE_TRUNCATED_SUFFIX}` } }) });
    const paths = { outputsDir: join(dir, "none"), reportsDir: join(dir, "none2") };
    expect(purgeLeak(d, vault, paths, { values: [V], secretNames: [] })).toMatchObject({ valueCount: 1, rewrittenEvents: 1 });
    const store = new SqliteStore(d);
    expect(store.get("dotMessages", "dss_1:0")?.message).toEqual({ content: seed.replace("pa ss$wo", "‹secret:leaked›") });
    // 太短的前缀（少于 4 个字）不动
    expect(store.get("dotMessages", "dss_1:1")?.message).toEqual({ content: `别的 pa${USER_MESSAGE_TRUNCATED_SUFFIX}` });
    expect(JSON.stringify(store.eventsAfter(0, 100))).not.toContain("pa ss$wo");
  });

  it("直接给出的值如果是已保存的密钥，用它的名字；什么都没有时不改", () => {
    const d = db();
    const dir = tmp();
    const vault = new FileSecretVault({ keyFile: join(dir, "k"), db: d });
    const emit = emitter(d);
    emit({ type: "secret.updated", payload: { name: "GH", deleted: false, ...vault.encrypt("ghp_123456") } });
    emit({ type: "notification.updated", payload: fx.notification({ body: "ghp_123456" }) });
    const paths = { outputsDir: join(dir, "none"), reportsDir: join(dir, "none2") };
    expect(purgeLeak(d, vault, paths, { values: [], secretNames: [] })).toEqual({ secretNames: [], valueCount: 0, rewrittenEvents: 0, rewrittenFiles: 0 });
    expect(purgeLeak(d, vault, paths, { values: ["ghp_123456"], secretNames: [] })).toMatchObject({ valueCount: 1, rewrittenEvents: 1 });
    expect(new SqliteStore(d).get("notifications", "ntf_1")?.body).toBe("‹secret:GH›");
  });
});
