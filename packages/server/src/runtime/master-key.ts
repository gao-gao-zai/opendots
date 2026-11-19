// SPDX-License-Identifier: GPL-3.0-or-later
// 主密钥文件放在哪（design 10.2、D-78 第 2 点"和数据目录分开存放"），以及从旧位置（<数据目录>/master.key）搬过来。
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";

export const MASTER_KEY_ENV = "OPENDOTS_MASTER_KEY_FILE";

/** 搬迁时临时文件的标记：`<主密钥文件>.migrating-<进程号>`。 */
const MIGRATING_MARK = ".migrating-";

export interface MasterKeyLocationInput {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  home?: string;
}

function pathFor(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/** 默认数据目录 ~/.opendots（D-129）。放在这里是因为主密钥的默认位置要跟它比。 */
export function defaultDataDir(home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).join(home, ".opendots");
}

/**
 * OpenDots 专用的配置目录（主密钥默认放在这里）：
 * Linux 等：$XDG_CONFIG_HOME/opendots（没设或不是绝对路径时用 ~/.config）；
 * macOS：~/Library/Application Support/OpenDots；Windows：%APPDATA%\OpenDots。
 */
export function masterKeyConfigDir(input: MasterKeyLocationInput = {}): string {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const home = input.home ?? homedir();
  const p = pathFor(platform);
  if (platform === "win32") return p.join(env.APPDATA || p.join(home, "AppData", "Roaming"), "OpenDots");
  if (platform === "darwin") return p.join(home, "Library", "Application Support", "OpenDots");
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && p.isAbsolute(xdg) ? xdg : p.join(home, ".config");
  return p.join(base, "opendots");
}

/**
 * 数据目录的规范写法，用来区分不同的数据目录：解析符号链接（目录还不存在时，解析到最近一层存在的上级，再接上剩下的部分，
 * 这样第一次启动建目录前后算出来的一样）；Windows 不区分大小写，统一成小写。
 * 只在 platform 就是当前系统时才去读文件系统（测试里模拟别的系统时只做字符串上的规范化）。
 */
function canonicalDir(dir: string, platform: NodeJS.Platform): string {
  const p = pathFor(platform);
  let out = p.resolve(dir);
  if (platform === process.platform) {
    const rest: string[] = [];
    let cur = out;
    for (;;) {
      try {
        out = p.join(realpathSync.native(cur), ...rest.reverse());
        break;
      } catch {
        const parent = p.dirname(cur);
        if (parent === cur) break;
        rest.push(p.basename(cur));
        cur = parent;
      }
    }
  }
  return platform === "win32" ? out.toLowerCase() : out;
}

/**
 * 主密钥文件的默认位置：OPENDOTS_MASTER_KEY_FILE 优先；否则放在 OpenDots 的配置目录（masterKeyConfigDir）里，按数据目录区分——
 * 默认数据目录（~/.opendots）用 <配置目录>/master.key；其他数据目录各用一把：
 * <配置目录>/keys/<数据目录规范路径的 sha256 前 16 个十六进制>/master.key。
 * 这样多个数据目录（OPENDOTS_DATA_DIR）的主密钥互不干扰，升级时各自的旧主密钥也各搬各的。
 */
export function defaultMasterKeyFile(dataDir: string, input: MasterKeyLocationInput = {}): string {
  const env = input.env ?? process.env;
  const platform = input.platform ?? process.platform;
  const home = input.home ?? homedir();
  const p = pathFor(platform);
  const override = env[MASTER_KEY_ENV];
  if (override) return p.isAbsolute(override) ? p.normalize(override) : p.resolve(override);
  const configDir = masterKeyConfigDir({ env, platform, home });
  const dir = canonicalDir(dataDir, platform);
  if (dir === canonicalDir(defaultDataDir(home, platform), platform)) return p.join(configDir, "master.key");
  const id = createHash("sha256").update(dir).digest("hex").slice(0, 16);
  return p.join(configDir, "keys", id, "master.key");
}

/** 旧版本放主密钥的位置（数据目录里）。它还在时，拒绝读取也要继续挡住它。 */
export function legacyMasterKeyFile(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).join(dataDir, "master.key");
}

export type MasterKeyMigration = "none" | "moved" | "removed_duplicate";

export class MasterKeyConflictError extends Error {
  constructor(legacyFile: string, keyFile: string) {
    super(
      `主密钥文件冲突：旧位置 ${legacyFile} 和新位置 ${keyFile} 都有主密钥，而且内容不同。` +
        `OpenDots 不知道该用哪一个，拒绝启动，两份都没有动。` +
        `这两份很可能都有用（比如新位置那份属于另一个数据目录），请不要删掉其中任何一份。` +
        `可以设环境变量 ${MASTER_KEY_ENV}，给这个数据目录单独指定一个主密钥文件（一个还不存在、在数据目录外面的路径），再启动时会把旧位置的主密钥搬过去。`,
    );
    this.name = "MasterKeyConflictError";
  }
}

/**
 * 数据库里已经有加密保存的密钥，主密钥文件却不存在：新建一把主密钥解不开它们（脱敏时也认不出这些值），所以拒绝启动。
 * 默认位置按数据目录区分，移动过数据目录、换了路径写法时最容易遇到：原来那把还在原来的位置。
 */
export class MasterKeyMissingError extends Error {
  constructor(keyFile: string, storedSecrets: number, candidates: readonly string[]) {
    super(
      `主密钥文件 ${keyFile} 不存在，但数据库里已经加密保存了 ${storedSecrets} 个密钥。新建主密钥会让它们再也解不开，OpenDots 拒绝启动，什么都没有改。` +
        `主密钥的默认位置按数据目录区分：如果移动过数据目录（或者换了个路径写法），原来的主密钥还在原来那个数据目录对应的位置。` +
        (candidates.length > 0 ? `配置目录里现有的主密钥文件：${candidates.join("、")}。` : "") +
        `找到能解开这些密钥的那一份后，设环境变量 ${MASTER_KEY_ENV} 指向它（或者把它挪到 ${keyFile}）再启动。`,
    );
    this.name = "MasterKeyMissingError";
  }
}

/** 配置目录里现有的主密钥文件（<配置目录>/master.key 和 keys/<编号>/master.key），只列路径、不读内容，给报错当线索。 */
export function existingMasterKeyFiles(configDir: string): string[] {
  const found: string[] = [];
  const isFile = (f: string) => {
    try {
      return statSync(f).isFile();
    } catch {
      return false;
    }
  };
  const top = join(configDir, "master.key");
  if (isFile(top)) found.push(top);
  let ids: string[] = [];
  try {
    ids = readdirSync(join(configDir, "keys")).sort();
  } catch {
    // 没有 keys/ 子目录
  }
  for (const id of ids) {
    const f = join(configDir, "keys", id, "master.key");
    if (isFile(f)) found.push(f);
  }
  return found;
}

/** 启动时、建密钥库之前调用：主密钥文件不存在而库里已有密文时抛 MasterKeyMissingError。 */
export function assertMasterKeyPresent(input: { keyFile: string; storedSecrets: number; configDir: string }): void {
  if (input.storedSecrets <= 0) return;
  try {
    statSync(input.keyFile);
    return;
  } catch (e) {
    if (errCode(e) !== "ENOENT") return; // 读得到读不到交给 loadOrCreateMasterKey 报
  }
  throw new MasterKeyMissingError(input.keyFile, input.storedSecrets, existingMasterKeyFiles(input.configDir));
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

function readIfExists(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch (err) {
    if (errCode(err) === "ENOENT") return null;
    throw err;
  }
}

/** 读旧位置的主密钥：不存在、是目录、是空文件都当作没有（拒绝读取那边可能补建过空文件）。 */
function readLegacy(file: string): Buffer | null {
  try {
    const data = readFileSync(file);
    return data.length > 0 ? data : null;
  } catch (err) {
    const code = errCode(err);
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return null;
    throw err;
  }
}

/**
 * 新旧两个路径是不是同一个文件（符号链接、硬链接、不区分大小写的文件系统）：比 dev + ino，再比真实路径。
 * 判断不了时当作是同一个——宁可不删旧文件，也不能把唯一的一份删掉。
 */
function isSameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a, { bigint: true });
    const sb = statSync(b, { bigint: true });
    if (sa.ino !== 0n && sa.dev === sb.dev && sa.ino === sb.ino) return true;
    const ra = realpathSync.native(a);
    const rb = realpathSync.native(b);
    return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
  } catch {
    return true;
  }
}

export function fsyncDir(dir: string): void {
  try {
    const dfd = openSync(dir, "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // Windows 上不能打开目录做 fsync；目录 fsync 只是尽力而为
  }
}

/** 文件系统不支持硬链接时 linkSync 报的错（比如 FAT）：退回到直接独占创建。 */
const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/** 独占创建目标文件并写入、落盘；目标已存在时返回 false。写到一半失败时删掉写了一半的目标。 */
function writeExclusive(file: string, data: Buffer): boolean {
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (e) {
    if (errCode(e) === "EEXIST") return false;
    throw e;
  }
  let ok = false;
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
    ok = true;
  } finally {
    closeSync(fd);
    if (!ok) {
      try {
        unlinkSync(file);
      } catch {
        // 删不掉不影响报错
      }
    }
  }
  return true;
}

export type LinkFn = (existingPath: string, newPath: string) => void;

/**
 * 独占地把主密钥放到目标位置，绝不覆盖已有的文件：先完整写好临时文件并 fsync，再 link 成目标文件
 * （目标已存在时 link 报 EEXIST，返回 false）。临时文件无论成败都删掉。
 */
function placeExclusively(file: string, data: Buffer, link: LinkFn): boolean {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}${MIGRATING_MARK}${process.pid}`;
  const fd = openSync(tmp, "wx", 0o600);
  let placed: boolean;
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      link(tmp, file);
      placed = true;
    } catch (e) {
      const code = errCode(e) ?? "";
      if (code === "EEXIST") placed = false;
      else if (LINK_UNSUPPORTED.has(code)) placed = writeExclusive(file, data);
      else throw e;
    }
  } finally {
    // 从建好临时文件起，任何一步失败（写入、fsync、link）都把它删掉：里面是完整的主密钥。
    try {
      unlinkSync(tmp);
    } catch {
      // 删不掉的留给下次启动清理（cleanStaleMigrationFiles）
    }
  }
  if (placed) fsyncDir(dir);
  return placed;
}

/**
 * 把旧位置的主密钥搬到新位置：
 * 只有旧的 → 独占地写到新位置（落盘）再删旧的；两个都有且一样 → 删旧的；两个都有但不一样 → 抛 MasterKeyConflictError，两个都不动；
 * 旧的不存在（或是空文件、目录）、新旧是同一个文件 → 什么都不做。
 * 写新位置时绝不覆盖：别的进程抢先建好了新位置的文件，就按"两个都有"处理。删旧文件之前总是再读一次新位置，确认内容一样。
 * 中途崩溃也安全：新文件建好之后、删旧文件之前崩溃，下次启动看到两个一样的，删旧的即可。
 */
export function migrateLegacyMasterKey(input: { legacyFile: string; keyFile: string; link?: LinkFn }): MasterKeyMigration {
  const { legacyFile, keyFile } = input;
  if (resolve(legacyFile) === resolve(keyFile)) return "none";
  const old = readLegacy(legacyFile);
  if (!old) return "none";
  let placed = false;
  if (readIfExists(keyFile) === null) placed = placeExclusively(keyFile, old, input.link ?? linkSync);
  // 删旧文件之前再读一次新位置：必须和旧的一模一样。
  const current = readIfExists(keyFile);
  if (current === null) throw new Error(`主密钥文件 ${keyFile} 写好后又不见了，旧位置的主密钥 ${legacyFile} 没有删`);
  if (!current.equals(old)) throw new MasterKeyConflictError(legacyFile, keyFile);
  // 同一个文件换了个写法（符号链接、硬链接、大小写不同）：删了就把唯一的一份删掉了。
  if (isSameFile(legacyFile, keyFile)) return "none";
  unlinkSync(legacyFile);
  return placed ? "moved" : "removed_duplicate";
}

/**
 * 清理以前搬迁时中途崩溃留下的临时文件（`<主密钥文件>.migrating-*`，里面是完整的主密钥）。
 * 返回删掉的和删不掉的文件。目录不存在时什么都不做。
 */
export function cleanStaleMigrationFiles(keyFile: string): { removed: string[]; failed: string[] } {
  const dir = dirname(keyFile);
  const prefix = `${basename(keyFile)}${MIGRATING_MARK}`;
  const removed: string[] = [];
  const failed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    const code = errCode(e);
    if (code === "ENOENT" || code === "ENOTDIR") return { removed, failed };
    throw e;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const file = join(dir, name);
    try {
      unlinkSync(file);
      removed.push(file);
    } catch (e) {
      if (errCode(e) !== "ENOENT") failed.push(file);
    }
  }
  return { removed, failed };
}

/** 主密钥文件是否落在数据目录里（显式指定成这样时只提醒，不拒绝）。 */
export function isInsideDir(dir: string, file: string): boolean {
  const rel = relative(resolve(dir), resolve(file));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 启动时（建主密钥之前）调用：清理搬迁中途崩溃留下的临时文件；搬旧位置的主密钥；主密钥被显式放进数据目录时提醒一句。
 * 冲突时抛错，拒绝启动。
 */
export function prepareMasterKeyFile(
  paths: { dataDir: string; masterKeyFile: string },
  logger: { info(msg: string, extra?: unknown): void; warn(msg: string, extra?: unknown): void },
): MasterKeyMigration {
  const stale = cleanStaleMigrationFiles(paths.masterKeyFile);
  if (stale.removed.length > 0) logger.info("删掉了上次搬主密钥时中途留下的临时文件", { removed: stale.removed });
  if (stale.failed.length > 0) logger.warn("上次搬主密钥时留下的临时文件删不掉，里面是完整的主密钥，请手动删除", { files: stale.failed });
  const legacyFile = legacyMasterKeyFile(paths.dataDir);
  if (isInsideDir(paths.dataDir, paths.masterKeyFile)) {
    logger.warn("主密钥文件在数据目录里，备份数据目录时会连主密钥一起带走（D-78 第 2 点要求分开放）", { masterKeyFile: paths.masterKeyFile });
  }
  const result = migrateLegacyMasterKey({ legacyFile, keyFile: paths.masterKeyFile });
  if (result === "moved") logger.info("主密钥文件已从数据目录搬到单独的位置", { from: legacyFile, to: paths.masterKeyFile });
  if (result === "removed_duplicate") logger.info("数据目录里留有一份相同的旧主密钥，已删除", { removed: legacyFile, kept: paths.masterKeyFile });
  return result;
}
