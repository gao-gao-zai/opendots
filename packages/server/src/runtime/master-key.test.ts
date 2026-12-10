// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDotsOptions } from "../app.ts";
import { resolvePaths } from "./basics.ts";
import { denyReadPaths } from "./env.ts";
import {
  cleanStaleMigrationFiles,
  defaultMasterKeyFile,
  isInsideDir,
  legacyMasterKeyFile,
  masterKeyConfigDir,
  MasterKeyConflictError,
  MasterKeyMissingError,
  migrateLegacyMasterKey,
  prepareMasterKeyFile,
} from "./master-key.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "od-mk-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const KEY_A = Buffer.alloc(32, 1);
const KEY_B = Buffer.alloc(32, 2);

describe("主密钥文件的默认位置", () => {
  it("OPENDOTS_MASTER_KEY_FILE 优先，任何系统都一样", () => {
    expect(defaultMasterKeyFile("/srv/data", { env: { OPENDOTS_MASTER_KEY_FILE: "/srv/keys/od.key", XDG_CONFIG_HOME: "/x" }, platform: "linux", home: "/home/u" })).toBe("/srv/keys/od.key");
    expect(defaultMasterKeyFile("D:\\data", { env: { OPENDOTS_MASTER_KEY_FILE: "D:\\keys\\od.key", APPDATA: "C:\\A" }, platform: "win32", home: "C:\\Users\\u" })).toBe("D:\\keys\\od.key");
  });

  it("Linux：有 XDG_CONFIG_HOME 用它，没有（或不是绝对路径）用 ~/.config", () => {
    expect(defaultMasterKeyFile("/home/u/.opendots", { env: { XDG_CONFIG_HOME: "/cfg" }, platform: "linux", home: "/home/u" })).toBe("/cfg/opendots/master.key");
    expect(defaultMasterKeyFile("/home/u/.opendots", { env: {}, platform: "linux", home: "/home/u" })).toBe("/home/u/.config/opendots/master.key");
    expect(defaultMasterKeyFile("/home/u/.opendots", { env: { XDG_CONFIG_HOME: "relative/cfg" }, platform: "linux", home: "/home/u" })).toBe("/home/u/.config/opendots/master.key");
    expect(defaultMasterKeyFile("/home/u/.opendots", { env: { XDG_CONFIG_HOME: "" }, platform: "freebsd", home: "/home/u" })).toBe("/home/u/.config/opendots/master.key");
  });

  it("macOS：~/Library/Application Support/OpenDots", () => {
    expect(defaultMasterKeyFile("/Users/u/.opendots", { env: { XDG_CONFIG_HOME: "/cfg" }, platform: "darwin", home: "/Users/u" })).toBe("/Users/u/Library/Application Support/OpenDots/master.key");
  });

  it("Windows：%APPDATA%\\OpenDots，没有 APPDATA 时用 <主目录>\\AppData\\Roaming", () => {
    expect(defaultMasterKeyFile("C:\\Users\\u\\.opendots", { env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, platform: "win32", home: "C:\\Users\\u" })).toBe("C:\\Users\\u\\AppData\\Roaming\\OpenDots\\master.key");
    expect(defaultMasterKeyFile("C:\\Users\\u\\.opendots", { env: {}, platform: "win32", home: "C:\\Users\\u" })).toBe("C:\\Users\\u\\AppData\\Roaming\\OpenDots\\master.key");
  });

  it("默认位置不在默认数据目录里", () => {
    const key = defaultMasterKeyFile("/home/u/.opendots", { env: {}, platform: "linux", home: "/home/u" });
    expect(isInsideDir("/home/u/.opendots", key)).toBe(false);
    expect(isInsideDir("/home/u/.opendots", "/home/u/.opendots/master.key")).toBe(true);
  });

  it("resolvePaths 用传进来的主密钥文件，不再放进数据目录", () => {
    const p = resolvePaths("/d/data", "/d/keys/master.key");
    expect(p.masterKeyFile).toBe("/d/keys/master.key");
    expect(p.dbFile).toBe(join("/d/data", "opendots.db"));
  });

  it("拒绝读取：新位置总是挡住；数据目录里的旧位置只在还存在时才列进来", () => {
    const root = tmp();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    const keyFile = join(root, "k", "master.key");
    const list = () => denyReadPaths({ paths: resolvePaths(dataDir, keyFile), home: join(root, "home"), codexHome: null, env: {}, platform: "linux" });
    expect(list()).toContain(keyFile);
    expect(list()).not.toContain(legacyMasterKeyFile(dataDir));
    writeFileSync(legacyMasterKeyFile(dataDir), KEY_A);
    expect(list()).toContain(legacyMasterKeyFile(dataDir));
  });

  it("拒绝读取：主密钥在 OpenDots 的配置目录里（含 keys/ 子目录）时整个目录都挡住；显式指到别处时只挡文件本身", () => {
    const root = tmp();
    const home = join(root, "home");
    const env = { XDG_CONFIG_HOME: join(root, "cfg"), APPDATA: join(root, "cfg") };
    const cfgDir = masterKeyConfigDir({ env, platform: process.platform, home });
    const deny = (dataDir: string, keyFile: string) => denyReadPaths({ paths: resolvePaths(dataDir, keyFile), home, codexHome: null, env, platform: process.platform });
    const other = join(root, "other-data");
    const keyed = defaultMasterKeyFile(other, { env, platform: process.platform, home });
    expect(keyed.startsWith(join(cfgDir, "keys"))).toBe(true);
    expect(deny(other, keyed)).toContain(cfgDir);
    expect(deny(join(home, ".opendots"), join(cfgDir, "master.key"))).toContain(cfgDir);
    // 用 OPENDOTS_MASTER_KEY_FILE 指到 home 里：不拒绝整个 home，也不列还不存在的配置目录
    const custom = join(home, "od.key");
    const list = deny(other, custom);
    expect(list).toContain(custom);
    expect(list).not.toContain(home);
    expect(list).not.toContain(cfgDir);
    expect(list).not.toContain(join(home, ".config", "opendots"));
    // 配置目录已经存在（比如别的数据目录的主密钥在里面）时也挡住
    mkdirSync(cfgDir, { recursive: true });
    expect(deny(other, custom)).toContain(cfgDir);
  });
});

describe("主密钥的默认位置按数据目录区分", () => {
  const sha16 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

  it("默认数据目录用 <配置目录>/master.key，其他数据目录用 <配置目录>/keys/<哈希>/master.key，互不相同", () => {
    const root = tmp();
    const home = join(root, "home");
    const env = { XDG_CONFIG_HOME: join(root, "cfg"), APPDATA: join(root, "cfg") };
    const o = { env, platform: process.platform, home };
    const cfgDir = masterKeyConfigDir(o);
    const canonical = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
    expect(defaultMasterKeyFile(join(home, ".opendots"), o)).toBe(join(cfgDir, "master.key"));
    const a = defaultMasterKeyFile(join(root, "a"), o);
    const b = defaultMasterKeyFile(join(root, "b"), o);
    expect(a).toBe(join(cfgDir, "keys", sha16(canonical(join(root, "a"))), "master.key"));
    expect(b).toBe(join(cfgDir, "keys", sha16(canonical(join(root, "b"))), "master.key"));
    expect(a).not.toBe(b);
    // OPENDOTS_MASTER_KEY_FILE 仍然优先
    expect(defaultMasterKeyFile(join(root, "a"), { ...o, env: { ...env, OPENDOTS_MASTER_KEY_FILE: join(root, "custom.key") } })).toBe(join(root, "custom.key"));
  });

  it.skipIf(process.platform === "win32")("同一个数据目录换个写法（符号链接、多余的 ..、还没建出来）算出来的位置一样", () => {
    const root = tmp();
    const home = join(root, "home");
    const o = { env: { XDG_CONFIG_HOME: join(root, "cfg") }, platform: process.platform, home };
    const real = join(root, "real");
    // 还没建出来时和建出来之后一样
    const before = defaultMasterKeyFile(join(real, "data"), o);
    mkdirSync(join(real, "data"), { recursive: true });
    expect(defaultMasterKeyFile(join(real, "data"), o)).toBe(before);
    // 经过符号链接也一样
    symlinkSync(real, join(root, "link"));
    expect(defaultMasterKeyFile(join(root, "link", "data"), o)).toBe(before);
    expect(defaultMasterKeyFile(join(root, "link", "data", "x", ".."), o)).toBe(before);
    // 默认数据目录经过符号链接也认得出来
    mkdirSync(join(root, "realhome", ".opendots"), { recursive: true });
    symlinkSync(join(root, "realhome"), home);
    const def = process.platform === "darwin" ? join(home, "Library", "Application Support", "OpenDots", "master.key") : join(root, "cfg", "opendots", "master.key");
    expect(defaultMasterKeyFile(join(root, "realhome", ".opendots"), o)).toBe(def);
  });

  it("Windows 不区分大小写：只差大小写的数据目录用同一个位置", () => {
    const o = { env: { APPDATA: "C:\\A" }, platform: "win32" as const, home: "C:\\Users\\u" };
    const a = defaultMasterKeyFile("D:\\Work\\OD", o);
    expect(a).toBe(`C:\\A\\OpenDots\\keys\\${sha16("d:\\work\\od")}\\master.key`);
    expect(defaultMasterKeyFile("d:\\work\\od\\", o)).toBe(a);
    expect(defaultMasterKeyFile("C:\\USERS\\U\\.OpenDots", o)).toBe("C:\\A\\OpenDots\\master.key");
  });

  it("resolvePaths 不给主密钥文件时按数据目录取默认位置（只算路径，不写文件）", () => {
    const a = resolvePaths("/d/a").masterKeyFile;
    expect(a).toBe(defaultMasterKeyFile("/d/a"));
    if (!process.env.OPENDOTS_MASTER_KEY_FILE) expect(a).not.toBe(resolvePaths("/d/b").masterKeyFile);
  });

  it("升级：两个数据目录各有一把不同的旧主密钥，各搬到自己的位置，两边都能启动", () => {
    const root = tmp();
    const home = join(root, "home");
    const o = { env: { XDG_CONFIG_HOME: join(root, "cfg"), APPDATA: join(root, "cfg") }, platform: process.platform, home };
    const quiet = { info() {}, warn() {} };
    const dataDirs = [join(root, "A"), join(root, "B")];
    const keys = [KEY_A, KEY_B];
    dataDirs.forEach((d, i) => {
      mkdirSync(d);
      writeFileSync(legacyMasterKeyFile(d), keys[i]!);
    });
    const files = dataDirs.map((d) => defaultMasterKeyFile(d, o));
    expect(files[0]).not.toBe(files[1]);
    for (const f of files) expect(f.startsWith(root)).toBe(true);
    dataDirs.forEach((d, i) => {
      expect(prepareMasterKeyFile({ dataDir: d, masterKeyFile: files[i]! }, quiet)).toBe("moved");
    });
    files.forEach((f, i) => expect(readFileSync(f).equals(keys[i]!)).toBe(true));
    for (const d of dataDirs) expect(existsSync(legacyMasterKeyFile(d))).toBe(false);
  });
});

describe("从数据目录搬主密钥", () => {
  function setup() {
    const root = tmp();
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    return { dataDir, legacyFile: legacyMasterKeyFile(dataDir), keyFile: join(root, "cfg", "opendots", "master.key") };
  }

  it("只有旧的：搬到新位置（0600，目录 0700），删掉旧的，不留临时文件", () => {
    const s = setup();
    writeFileSync(s.legacyFile, KEY_A, { mode: 0o600 });
    expect(migrateLegacyMasterKey(s)).toBe("moved");
    expect(readFileSync(s.keyFile).equals(KEY_A)).toBe(true);
    expect(existsSync(s.legacyFile)).toBe(false);
    expect(readdirSync(join(s.keyFile, ".."))).toEqual(["master.key"]);
    if (process.platform !== "win32") {
      expect(statSync(s.keyFile).mode & 0o777).toBe(0o600);
      expect(statSync(join(s.keyFile, "..")).mode & 0o777).toBe(0o700);
    }
  });

  it("两个都有且一样：删掉旧的", () => {
    const s = setup();
    writeFileSync(s.legacyFile, KEY_A);
    mkdirSync(join(s.keyFile, ".."), { recursive: true });
    writeFileSync(s.keyFile, KEY_A);
    expect(migrateLegacyMasterKey(s)).toBe("removed_duplicate");
    expect(existsSync(s.legacyFile)).toBe(false);
    expect(readFileSync(s.keyFile).equals(KEY_A)).toBe(true);
  });

  it("两个都有但不一样：报错，两个都不动", () => {
    const s = setup();
    writeFileSync(s.legacyFile, KEY_A);
    mkdirSync(join(s.keyFile, ".."), { recursive: true });
    writeFileSync(s.keyFile, KEY_B);
    expect(() => migrateLegacyMasterKey(s)).toThrow(MasterKeyConflictError);
    expect(() => migrateLegacyMasterKey(s)).toThrow(/主密钥文件冲突.*拒绝启动/);
    expect(readFileSync(s.legacyFile).equals(KEY_A)).toBe(true);
    expect(readFileSync(s.keyFile).equals(KEY_B)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("新旧是同一个文件（数据目录是符号链接，主密钥显式指到真实路径）：什么都不做，主密钥还在", () => {
    const root = tmp();
    const real = join(root, "real");
    mkdirSync(real);
    symlinkSync(real, join(root, "link"));
    writeFileSync(join(real, "master.key"), KEY_A);
    expect(migrateLegacyMasterKey({ legacyFile: join(root, "link", "master.key"), keyFile: join(real, "master.key") })).toBe("none");
    expect(readFileSync(join(real, "master.key")).equals(KEY_A)).toBe(true);
    // 旧位置本身是指向新位置的符号链接也一样
    mkdirSync(join(root, "data"));
    symlinkSync(join(real, "master.key"), join(root, "data", "master.key"));
    expect(migrateLegacyMasterKey({ legacyFile: join(root, "data", "master.key"), keyFile: join(real, "master.key") })).toBe("none");
    expect(readFileSync(join(real, "master.key")).equals(KEY_A)).toBe(true);
  });

  it("新旧是同一个文件的两个硬链接：什么都不做，两个都在", () => {
    const s = setup();
    mkdirSync(join(s.keyFile, ".."), { recursive: true });
    writeFileSync(s.keyFile, KEY_A);
    linkSync(s.keyFile, s.legacyFile);
    expect(migrateLegacyMasterKey(s)).toBe("none");
    expect(readFileSync(s.keyFile).equals(KEY_A)).toBe(true);
    expect(existsSync(s.legacyFile)).toBe(true);
  });

  it("旧位置是空文件或目录：当作没有，不删不抛，也不建新文件", () => {
    const s = setup();
    writeFileSync(s.legacyFile, "");
    expect(migrateLegacyMasterKey(s)).toBe("none");
    expect(existsSync(s.legacyFile)).toBe(true);
    expect(existsSync(s.keyFile)).toBe(false);
    rmSync(s.legacyFile);
    mkdirSync(s.legacyFile);
    expect(migrateLegacyMasterKey(s)).toBe("none");
    expect(statSync(s.legacyFile).isDirectory()).toBe(true);
    expect(existsSync(s.keyFile)).toBe(false);
  });

  it("搬的时候新位置被别的进程抢先建好：不覆盖；内容不一样就报冲突、旧的不删，一样就删旧的", () => {
    const s = setup();
    writeFileSync(s.legacyFile, KEY_A);
    // 检查完"新位置不存在"、落盘之前，别的进程（另一个数据目录、或 loadOrCreateMasterKey）建好了新位置
    const racing = (content: Buffer) => (from: string, to: string) => {
      writeFileSync(to, content, { flag: "wx" });
      linkSync(from, to);
    };
    expect(() => migrateLegacyMasterKey({ ...s, link: racing(KEY_B) })).toThrow(MasterKeyConflictError);
    expect(readFileSync(s.keyFile).equals(KEY_B)).toBe(true);
    expect(readFileSync(s.legacyFile).equals(KEY_A)).toBe(true);
    expect(readdirSync(join(s.keyFile, ".."))).toEqual(["master.key"]);
    rmSync(s.keyFile);
    expect(migrateLegacyMasterKey({ ...s, link: racing(KEY_A) })).toBe("removed_duplicate");
    expect(readFileSync(s.keyFile).equals(KEY_A)).toBe(true);
    expect(existsSync(s.legacyFile)).toBe(false);
  });

  it("文件系统不支持硬链接（EPERM、ENOTSUP）：退回到独占创建，照样搬好", () => {
    for (const code of ["EPERM", "ENOTSUP"]) {
      const s = setup();
      writeFileSync(s.legacyFile, KEY_A);
      const noLink = () => {
        throw Object.assign(new Error(code), { code });
      };
      expect(migrateLegacyMasterKey({ ...s, link: noLink })).toBe("moved");
      expect(readFileSync(s.keyFile).equals(KEY_A)).toBe(true);
      expect(existsSync(s.legacyFile)).toBe(false);
      expect(readdirSync(join(s.keyFile, ".."))).toEqual(["master.key"]);
    }
  });

  it("落盘失败：临时文件删掉，旧的不动，新位置不留东西", () => {
    const s = setup();
    writeFileSync(s.legacyFile, KEY_A);
    const broken = () => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    };
    expect(() => migrateLegacyMasterKey({ ...s, link: broken })).toThrow("EIO");
    expect(readdirSync(join(s.keyFile, ".."))).toEqual([]);
    expect(readFileSync(s.legacyFile).equals(KEY_A)).toBe(true);
  });

  it("冲突报错提示用 OPENDOTS_MASTER_KEY_FILE 单独指定，不叫人删掉其中一把", () => {
    const msg = new MasterKeyConflictError("/d/master.key", "/k/master.key").message;
    expect(msg).toContain("OPENDOTS_MASTER_KEY_FILE");
    expect(msg).toContain("不要删掉");
    expect(msg).not.toMatch(/删掉（或移走备份）另一个/);
  });

  it("prepareMasterKeyFile 先清理上次搬迁中途留下的临时文件，别的文件不动", () => {
    const s = setup();
    const dir = join(s.keyFile, "..");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "master.key.migrating-424242"), KEY_A);
    writeFileSync(join(dir, "master.key.migrating-1"), KEY_A);
    writeFileSync(join(dir, "other.migrating-1"), "x");
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) };
    expect(prepareMasterKeyFile({ dataDir: s.dataDir, masterKeyFile: s.keyFile }, logger)).toBe("none");
    expect(readdirSync(dir)).toEqual(["other.migrating-1"]);
    expect(logs).toEqual(["删掉了上次搬主密钥时中途留下的临时文件"]);
    // 目录不存在时什么都不做
    expect(cleanStaleMigrationFiles(join(s.dataDir, "nope", "master.key"))).toEqual({ removed: [], failed: [] });
  });

  it("没有旧的，或新旧是同一个路径：什么都不做", () => {
    const s = setup();
    expect(migrateLegacyMasterKey(s)).toBe("none");
    expect(existsSync(s.keyFile)).toBe(false);
    writeFileSync(s.legacyFile, KEY_A);
    expect(migrateLegacyMasterKey({ legacyFile: s.legacyFile, keyFile: s.legacyFile })).toBe("none");
    expect(existsSync(s.legacyFile)).toBe(true);
  });

  it("prepareMasterKeyFile 记一条日志；主密钥被显式放进数据目录时提醒", () => {
    const s = setup();
    writeFileSync(s.legacyFile, KEY_A);
    const logs: string[] = [];
    const logger = { info: (m: string) => logs.push(`info ${m}`), warn: (m: string) => logs.push(`warn ${m}`) };
    expect(prepareMasterKeyFile({ dataDir: s.dataDir, masterKeyFile: s.keyFile }, logger)).toBe("moved");
    expect(logs).toEqual(["info 主密钥文件已从数据目录搬到单独的位置"]);
    logs.length = 0;
    expect(prepareMasterKeyFile({ dataDir: s.dataDir, masterKeyFile: join(s.dataDir, "keys", "k") }, logger)).toBe("none");
    expect(logs[0]).toMatch(/^warn 主密钥文件在数据目录里/);
  });

  it("库里已有密文、主密钥文件却不见了（比如移动过数据目录，默认位置跟着变了）：不悄悄新建主密钥，拒绝启动", async () => {
    const s = setup();
    const quiet = { info() {}, warn() {}, error() {} };
    const cfg = join(s.keyFile, "..", "..");
    // 配置目录指到临时目录（只有 Linux 用 XDG_CONFIG_HOME），报错里列出现有的主密钥文件
    const opts: OpenDotsOptions = { dataDir: s.dataDir, masterKeyFile: s.keyFile, port: null, logger: quiet, watchdog: false, createDriver: () => ({}) as never, hostEnv: { XDG_CONFIG_HOME: cfg } };
    const app = createOpenDots(opts);
    await app.run("user", { type: "secret.put", payload: { name: "DEMO_TOKEN", ...app.vault.encrypt("demo-value") } });
    await app.stop();
    const moved = join(cfg, "opendots", "keys", "0123456789abcdef", "master.key");
    let err: unknown = null;
    try {
      createOpenDots({ ...opts, masterKeyFile: moved });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MasterKeyMissingError);
    const msg = (err as Error).message;
    expect(msg).toContain(moved);
    expect(msg).toContain("OPENDOTS_MASTER_KEY_FILE");
    if (process.platform === "linux") expect(msg).toContain(s.keyFile);
    expect(existsSync(moved)).toBe(false);
    // 原来的主密钥没动，指回去照样能解开；实例锁也放开了
    const again = createOpenDots(opts);
    expect(again.vault.reveal("DEMO_TOKEN")).toBe("demo-value");
    await again.stop();
  });

  it("库里没有密文时，主密钥文件不存在就照常新建", async () => {
    const s = setup();
    const quiet = { info() {}, warn() {}, error() {} };
    const app = createOpenDots({ dataDir: s.dataDir, masterKeyFile: s.keyFile, port: null, logger: quiet, watchdog: false, createDriver: () => ({}) as never });
    expect(existsSync(s.keyFile)).toBe(true);
    await app.stop();
  });

  it("createOpenDots 启动前就搬好；冲突时拒绝启动", async () => {
    const s = setup();
    writeFileSync(s.legacyFile, KEY_A);
    const quiet = { info() {}, warn() {}, error() {} };
    const app = createOpenDots({ dataDir: s.dataDir, masterKeyFile: s.keyFile, port: null, logger: quiet, watchdog: false, createDriver: () => ({}) as never });
    expect(app.paths.masterKeyFile).toBe(s.keyFile);
    expect(existsSync(s.legacyFile)).toBe(false);
    const enc = app.vault.encrypt("v");
    expect(app.vault.decrypt(enc.ciphertext, enc.nonce)).toBe("v");
    await app.stop();
    writeFileSync(s.legacyFile, KEY_B);
    expect(() => createOpenDots({ dataDir: s.dataDir, masterKeyFile: s.keyFile, port: null, logger: quiet, watchdog: false, createDriver: () => ({}) as never })).toThrow(MasterKeyConflictError);
  });
});
