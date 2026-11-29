// SPDX-License-Identifier: GPL-3.0-or-later
// 助手在 HELLO 里报的身份事实（m7-spec 3.5"握手"）：boot id、machine-id 的哈希、uid、助手版本。
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export interface HelperFacts {
  /** 助手自己文件内容的 sha256（3.5：版本号就是内容的 sha256）。 */
  helperVersion: string;
  /** /proc/sys/kernel/random/boot_id 去掉连字符。 */
  bootId: string;
  identity: { machineIdHash: string; uid: number };
}

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

/** boot id 文件的内容 → 32 位小写十六进制。不合格抛错。 */
export function parseBootId(text: string): string {
  const id = text.trim().toLowerCase().replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("boot_id 的格式不对");
  return id;
}

/** 按顺序找 machine-id 的文件（3.5）：前一个不存在、读不了或者规范化后是空的（容器、精简镜像里常见），就换下一个。 */
export const MACHINE_ID_FILES: readonly string[] = Object.freeze(["/etc/machine-id", "/var/lib/dbus/machine-id"]);

/**
 * machine-id 的规范化：按字节删掉所有空格、制表符、回车、换行、NUL（和探测脚本 od_mid 的 `tr -d ' \t\r\n\000'` 一样），
 * 其余字节原样保留。探测算的哈希和 HELLO 报的身份要一致，两边必须用同一条规则。
 */
export function normalizeMachineId(raw: Buffer | string): Buffer {
  const b = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  return Buffer.from(b.filter((c) => c !== 0x20 && c !== 0x09 && c !== 0x0d && c !== 0x0a && c !== 0x00));
}

/** machine-id 文件的内容 → 规范化后的 sha256。空的抛错。 */
export function hashMachineId(raw: Buffer | string): string {
  const id = normalizeMachineId(raw);
  if (id.length === 0) throw new Error("machine-id 是空的");
  return sha256(id);
}

/** 按 `paths` 的顺序找第一个规范化后不空的 machine-id，返回它的哈希。都没有时抛错。 */
export async function readMachineIdHash(paths: readonly string[] = MACHINE_ID_FILES, read: (p: string) => Promise<Buffer> = (p) => readFile(p)): Promise<string> {
  for (const p of paths) {
    let raw: Buffer;
    try {
      raw = await read(p);
    } catch {
      continue;
    }
    if (normalizeMachineId(raw).length > 0) return hashMachineId(raw);
  }
  throw new Error(`读不到 machine-id（${paths.join("、")} 都不存在或是空的）`);
}

/** 在服务器上读身份事实。`selfPath` 是助手自己的文件。 */
export async function readHelperFacts(selfPath: string): Promise<HelperFacts> {
  const [self, boot, machineIdHash] = await Promise.all([readFile(selfPath), readFile("/proc/sys/kernel/random/boot_id", "utf8"), readMachineIdHash()]);
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("拿不到 uid（助手只在 Linux 上跑）");
  return { helperVersion: sha256(self), bootId: parseBootId(boot), identity: { machineIdHash, uid } };
}
