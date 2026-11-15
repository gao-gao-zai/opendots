// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots } from "../app.ts";
import { resolvePaths } from "./basics.ts";
import { denyReadPaths } from "./env.ts";
import { defaultMasterKeyFile, isInsideDir, legacyMasterKeyFile, MasterKeyConflictError, migrateLegacyMasterKey, prepareMasterKeyFile } from "./master-key.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "od-mk-"));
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
    expect(defaultMasterKeyFile({ env: { OPENDOTS_MASTER_KEY_FILE: "/srv/keys/od.key", XDG_CONFIG_HOME: "/x" }, platform: "linux", home: "/home/u" })).toBe("/srv/keys/od.key");
    expect(defaultMasterKeyFile({ env: { OPENDOTS_MASTER_KEY_FILE: "D:\\keys\\od.key", APPDATA: "C:\\A" }, platform: "win32", home: "C:\\Users\\u" })).toBe("D:\\keys\\od.key");
  });

  it("Linux：有 XDG_CONFIG_HOME 用它，没有（或不是绝对路径）用 ~/.config", () => {
    expect(defaultMasterKeyFile({ env: { XDG_CONFIG_HOME: "/cfg" }, platform: "linux", home: "/home/u" })).toBe("/cfg/opendots/master.key");
    expect(defaultMasterKeyFile({ env: {}, platform: "linux", home: "/home/u" })).toBe("/home/u/.config/opendots/master.key");
    expect(defaultMasterKeyFile({ env: { XDG_CONFIG_HOME: "relative/cfg" }, platform: "linux", home: "/home/u" })).toBe("/home/u/.config/opendots/master.key");
    expect(defaultMasterKeyFile({ env: { XDG_CONFIG_HOME: "" }, platform: "freebsd", home: "/home/u" })).toBe("/home/u/.config/opendots/master.key");
  });

  it("macOS：~/Library/Application Support/OpenDots", () => {
    expect(defaultMasterKeyFile({ env: { XDG_CONFIG_HOME: "/cfg" }, platform: "darwin", home: "/Users/u" })).toBe("/Users/u/Library/Application Support/OpenDots/master.key");
  });

  it("Windows：%APPDATA%\\OpenDots，没有 APPDATA 时用 <主目录>\\AppData\\Roaming", () => {
    expect(defaultMasterKeyFile({ env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, platform: "win32", home: "C:\\Users\\u" })).toBe("C:\\Users\\u\\AppData\\Roaming\\OpenDots\\master.key");
    expect(defaultMasterKeyFile({ env: {}, platform: "win32", home: "C:\\Users\\u" })).toBe("C:\\Users\\u\\AppData\\Roaming\\OpenDots\\master.key");
  });

  it("默认位置不在默认数据目录里", () => {
    const key = defaultMasterKeyFile({ env: {}, platform: "linux", home: "/home/u" });
    expect(isInsideDir("/home/u/.opendots", key)).toBe(false);
    expect(isInsideDir("/home/u/.opendots", "/home/u/.opendots/master.key")).toBe(true);
  });

  it("resolvePaths 用传进来的主密钥文件，不再放进数据目录", () => {
    const p = resolvePaths("/d/data", "/d/keys/master.key");
    expect(p.masterKeyFile).toBe("/d/keys/master.key");
    expect(p.dbFile).toBe("/d/data/opendots.db");
  });

  it("拒绝读取同时挡住新位置和数据目录里的旧位置", () => {
    const list = denyReadPaths({ paths: resolvePaths("/d/data", "/k/opendots/master.key"), home: "/home/u", codexHome: null });
    expect(list).toContain("/k/opendots/master.key");
    expect(list).toContain(legacyMasterKeyFile("/d/data"));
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
