// SPDX-License-Identifier: GPL-3.0-or-later
// 清除泄露（D-134 第 5 点）在信息搜集这边的部分（m2-spec 7.7"清除泄露的范围加上 <数据目录>/info/"，场景 53）：
// 把 `<数据目录>/info/` 下的文本文件（log.jsonl、pages/*.md、pages/*.json、result.json、result.md）原地改写成脱敏版本。
// 只在入库、写文件前脱敏不够：泄露的值可能是之后才登记成密钥的。secrets/purge.ts 只改写 outputs/ 和 reports/，
// app.ts 在它之后调这里。和它一样：必须在命令总线的同一个线程里同步调用。
import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createRedactor, LEAKED_VALUE_NAME, SECRET_MIN_LENGTH, type PurgeLeakRequest, type Redactor, type SecretValue } from "../secrets/index.ts";
import type { SecretVault } from "../types.ts";
import { infoRootDir } from "./files.ts";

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

function rewriteDir(dir: string, redactor: Redactor): number {
  let n = 0;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    // 符号链接不跟：info/ 下平台自己只写普通文件，链接多半是别人放的。
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      n += rewriteDir(p, redactor);
      continue;
    }
    if (!ent.isFile()) continue;
    const buf = readFileSync(p);
    if (buf.subarray(0, 8192).includes(0)) continue;
    const text = buf.toString("utf8");
    const after = redactFile(ent.name, text, redactor);
    if (after === text) continue;
    const tmp = `${p}.purge-${process.pid}.tmp`;
    writeFileSync(tmp, after, { mode: lstatSync(p).mode & 0o777 });
    renameSync(tmp, p);
    n++;
  }
  return n;
}

/** 改写 `<数据目录>/info/` 下含有泄露值的文件，返回改写了几个。 */
export function purgeInfoFiles(dataDir: string, redactor: Redactor): number {
  if (redactor.size === 0) return 0;
  const root = infoRootDir(dataDir);
  if (!existsSync(root)) return 0;
  return rewriteDir(root, redactor);
}
