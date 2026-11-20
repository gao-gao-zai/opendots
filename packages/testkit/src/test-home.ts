// SPDX-License-Identifier: GPL-3.0-or-later
// 测试不碰开发机真的主目录（~/.codex、~/.claude、~/.config、~/.gitconfig 这些）：
// - realHomes()：真的主目录（系统账户里登记的，和启动测试时的 HOME），守卫拿它们比对；
// - processTestHome()：这个测试进程自己的临时主目录（testkit 的 git()、假子进程用），进程退出时删掉；
// - homeIsolationProblems(env)：env 里 HOME、CODEX_HOME、XDG_CONFIG_HOME、GIT_CONFIG_GLOBAL 等指到真的主目录的，一条条列出来；
// - isolateProcessHome()：把这个进程的 HOME 换成临时目录（vitest 的 setupFiles 调，见 vitest-isolate-home.ts）。
// 主目录不能在 codex 认的临时目录（TMPDIR，没设是 /tmp）里面：那样 codex 不在 CODEX_HOME 下建辅助程序，
// 输出里多一行 "WARNING: proceeding, even though we could not create PATH aliases"，和真用时不一样。
// 所以 isolateProcessHome 另给一个和主目录并列的 TMPDIR，场景给 <临时根目录>/tmp（scenario.ts）。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

/** isolateProcessHome 换掉 HOME 之前记下的原来的 HOME（放在 globalThis 上：同一个进程里各处读到的是同一个）。 */
const REAL_HOME_KEY = Symbol.for("opendots.test.realHome");
const PROCESS_HOME_KEY = Symbol.for("opendots.test.processHome");
const PROCESS_TMP_KEY = Symbol.for("opendots.test.processTmp");
/** isolateProcessHome 换掉 TMPDIR 之前的临时目录（processTestHome 建在它下面）。 */
const ORIG_TMP_KEY = Symbol.for("opendots.test.origTmp");

type Slots = Record<symbol, string | undefined>;
const slots = globalThis as unknown as Slots;

/** 指向主目录、各程序配置目录的环境变量：守卫逐个检查。 */
export const HOME_LIKE_ENV = ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "GNUPGHOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"] as const;

function canonical(p: string): string[] {
  const out = [resolve(p)];
  try {
    const r = realpathSync(p);
    if (!out.includes(r)) out.push(r);
  } catch {
    // 不存在：按字面比
  }
  return out;
}

/** 真的主目录：系统账户里登记的（不看 HOME），加上 isolateProcessHome 之前的 HOME。是根目录的不算（那样什么都在它下面）。 */
export function realHomes(): string[] {
  const out = new Set<string>();
  const add = (p: string | undefined) => {
    if (!p || !isAbsolute(p)) return;
    for (const c of canonical(p)) if (c !== resolve("/")) out.add(c);
  };
  try {
    add(userInfo().homedir);
  } catch {
    // 有的容器里没有账户记录
  }
  add(slots[REAL_HOME_KEY]);
  return [...out];
}

function inside(dir: string, p: string): boolean {
  const r = relative(dir, p);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/** p 是不是真的主目录或者它里面的东西。临时目录（现在的和 isolateProcessHome 之前的）里的不算（有的机器把 TMPDIR 放在主目录下面）。 */
export function isInRealHome(p: string, homes: readonly string[] = realHomes()): boolean {
  if (!isAbsolute(p)) return false;
  const paths = canonical(p);
  const tmps = [tmpdir(), slots[ORIG_TMP_KEY]].flatMap((t) => (t ? canonical(t) : []));
  return paths.some((c) => homes.some((h) => inside(h, c)) && !tmps.some((t) => inside(t, c)));
}

/** env 里指到真的主目录的变量（HOME、CODEX_HOME、git 的全局配置等），一条一句；没有问题返回空数组。HOME 必须给。 */
export function homeIsolationProblems(env: Readonly<Record<string, string | undefined>>, homes: readonly string[] = realHomes()): string[] {
  const problems: string[] = [];
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  if (!home) problems.push(`没有给 ${process.platform === "win32" ? "USERPROFILE" : "HOME"}：平台会退回真的主目录`);
  for (const k of HOME_LIKE_ENV) {
    const v = env[k];
    if (v && isInRealHome(v, homes)) problems.push(`${k}=${v} 在真的主目录（${homes.join("、")}）里`);
  }
  return problems;
}

/** 这个测试进程自己的临时主目录：第一次用时建，进程退出时删掉。 */
export function processTestHome(): string {
  const have = slots[PROCESS_HOME_KEY];
  if (have) return have;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "opendots-test-home-")));
  slots[PROCESS_HOME_KEY] = dir;
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 建一个空的主目录（场景用 <临时根目录>/home）。 */
export function makeTestHome(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * 把这个进程的环境换成不碰真主目录的样子：HOME（Windows 还有 USERPROFILE）换成 processTestHome()，
 * 去掉指到别处的 XDG_*、CODEX_HOME、CLAUDE_CONFIG_DIR、GNUPGHOME 和 git 的全局、系统配置（都按新的 HOME 算），
 * git 不读系统配置；TMPDIR 换成和主目录并列的另一个临时目录（主目录不在它里面，见文件开头），进程退出时删掉。
 * 之后 os.homedir()、os.tmpdir() 和继承 process.env 的子进程看到的都是这两个临时目录。重复调用不再换。
 */
export function isolateProcessHome(): string {
  if (slots[REAL_HOME_KEY] === undefined) slots[REAL_HOME_KEY] = (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) ?? "";
  const home = processTestHome();
  if (!slots[PROCESS_TMP_KEY]) {
    slots[ORIG_TMP_KEY] = tmpdir();
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "opendots-test-tmp-")));
    slots[PROCESS_TMP_KEY] = tmp;
    process.once("exit", () => rmSync(tmp, { recursive: true, force: true }));
    process.env.TMPDIR = tmp;
    if (process.platform === "win32") process.env.TEMP = process.env.TMP = tmp;
  }
  process.env.HOME = home;
  if (process.platform === "win32") process.env.USERPROFILE = home;
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GNUPGHOME", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) delete process.env[k];
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  return home;
}
