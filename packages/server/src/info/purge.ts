// SPDX-License-Identifier: GPL-3.0-or-later
// 清除泄露（D-134 第 5 点）在信息搜集这边的部分（m2-spec 7.7"清除泄露的范围加上 <数据目录>/info/"，场景 53）：
// 把 `<数据目录>/info/` 下的文本文件（log.jsonl、pages/*.md、pages/*.json、result.json、result.md）原地改写成脱敏版本。
// 只在入库、写文件前脱敏不够：泄露的值可能是之后才登记成密钥的。secrets/purge.ts 只改写 outputs/ 和 reports/，
// app.ts 在它之后调这里。和它一样：必须在命令总线的同一个线程里同步调用。
//
// 还在跑的任务（files.ts 文件头）：它的目录正有一步写到一半时，这个目录先只数要改写几个文件，真正的改写排进它的写入队列，
// 等那一步写完再做（不然 appendFile 可能写进被换掉的旧文件，丢一行）；没写到一半的当场改写。
// 不管哪种，这个任务之后再写的、交给模型的、交回的内容都过一遍这次的泄露值。
// 排进队列的改写可以用 infoPurgeSettled 等它做完。
import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRedactor, LEAKED_VALUE_NAME, SECRET_MIN_LENGTH, type PurgeLeakRequest, type Redactor, type SecretValue } from "../secrets/index.ts";
import type { SecretVault } from "../types.ts";
import { infoRootDir, infoWritersOf, infoWritersUnder } from "./files.ts";

/** 和 secrets/purge.ts 的 purgeLeak 同样的取值：按名字取当前保存的值，再加上直接给出的值。 */
export function leakRedactor(vault: Pick<SecretVault, "reveal" | "values">, req: PurgeLeakRequest): Redactor {
  const list: SecretValue[] = [];
  for (const name of req.secretNames) {
    const v = vault.reveal(name);
    if (v === null || v.length < SECRET_MIN_LENGTH) continue;
    list.push({ name, value: v });
  }
  const known = new Map(vault.values().map((x) => [x.value, x.name]));
  for (const v of req.values) list.push({ name: known.get(v) ?? LEAKED_VALUE_NAME, value: v });
  return createRedactor(list);
}

/** 一段 JSON 文本：按值脱敏（JSON 里转义过的写法照样认得出），解析不了就按文字。 */
function redactJson(text: string, redactor: Redactor, pretty: boolean): string {
  try {
    const before = JSON.parse(text) as unknown;
    const after = redactor.value(before);
    if (after === before) return text;
    return pretty ? `${JSON.stringify(after, null, 2)}\n` : JSON.stringify(after);
  } catch {
    return redactor.text(text);
  }
}

function redactFile(name: string, text: string, redactor: Redactor): string {
  if (name.endsWith(".jsonl")) {
    return text
      .split("\n")
      .map((line) => (line.trim() ? redactJson(line, redactor, false) : line))
      .join("\n");
  }
  if (name.endsWith(".json")) return redactJson(text, redactor, true);
  return redactor.text(text);
}

/** 改写一个文件；write 为 false 时只看要不要改写。返回要不要改写（含有泄露值）。 */
function rewriteFile(p: string, name: string, redactor: Redactor, write: boolean): boolean {
  const buf = readFileSync(p);
  if (buf.subarray(0, 8192).includes(0)) return false;
  const text = buf.toString("utf8");
  const after = redactFile(name, text, redactor);
  if (after === text) return false;
  if (write) {
    const tmp = `${p}.purge-${process.pid}.tmp`;
    writeFileSync(tmp, after, { mode: lstatSync(p).mode & 0o777 });
    renameSync(tmp, p);
  }
  return true;
}

function rewriteDir(dir: string, redactor: Redactor, write: boolean): number {
  let n = 0;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    // 符号链接不跟：info/ 下平台自己只写普通文件，链接多半是别人放的。
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      n += rewriteDir(p, redactor, write);
      continue;
    }
    if (ent.isFile() && rewriteFile(p, ent.name, redactor, write)) n++;
  }
  return n;
}

/** 排进写入队列、还没做完的改写（按 info/ 的绝对路径）。 */
const queued = new Map<string, Set<Promise<void>>>();

function track(root: string, p: Promise<void>): void {
  let set = queued.get(root);
  if (!set) queued.set(root, (set = new Set()));
  set.add(p);
  void p.finally(() => {
    set.delete(p);
    if (set.size === 0 && queued.get(root) === set) queued.delete(root);
  });
}

/** 一个任务目录：当场改写，或者（正写到一半时）排进它的写入队列（见文件头）。返回改写（或将要改写）了几个文件。 */
function purgeTaskDir(root: string, dir: string, redactor: Redactor): number {
  const busy = infoWritersOf(dir).filter((w) => w.busy);
  if (busy.length === 0) return rewriteDir(dir, redactor, true);
  const n = rewriteDir(dir, redactor, false);
  for (const w of busy) {
    track(
      root,
      w.afterQueued(() => {
        rewriteDir(dir, redactor, true);
      }),
    );
  }
  return n;
}

/**
 * 改写 `<数据目录>/info/` 下含有泄露值的文件，返回改写了几个。
 * 正在写到一半的任务目录：返回的是当时数出来的个数，改写排在它的写入队列里（infoPurgeSettled 等它做完）。
 */
export function purgeInfoFiles(dataDir: string, redactor: Redactor): number {
  if (redactor.size === 0) return 0;
  const root = infoRootDir(dataDir);
  // 先给所有还在跑的任务登记这次的泄露值：目录还没建好（mkdir 还在做）的也算，它之后写的照样换掉
  for (const w of infoWritersUnder(root)) w.addLeaked(redactor);
  if (!existsSync(root)) return 0;
  const key = resolve(root);
  let n = 0;
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) n += purgeTaskDir(key, p, redactor);
    else if (ent.isFile() && rewriteFile(p, ent.name, redactor, true)) n++;
  }
  return n;
}

/** 等排进写入队列的改写都做完（改写出错记在那个任务的写入错误里，这里不抛）。 */
export async function infoPurgeSettled(dataDir: string): Promise<void> {
  const set = queued.get(resolve(infoRootDir(dataDir)));
  if (set) await Promise.all(set);
}
