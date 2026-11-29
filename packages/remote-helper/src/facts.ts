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

/** machine-id 文件的内容 → sha256。空的抛错。 */
export function hashMachineId(text: string): string {
  const id = text.trim();
  if (id === "") throw new Error("machine-id 是空的");
  return sha256(id);
}

async function readFirst(paths: readonly string[]): Promise<string> {
  for (const p of paths) {
    try {
      return await readFile(p, "utf8");
    } catch {
      // 换下一个
    }
  }
  throw new Error(`读不到 ${paths.join("、")}`);
}

/** 在服务器上读身份事实。`selfPath` 是助手自己的文件。 */
export async function readHelperFacts(selfPath: string): Promise<HelperFacts> {
  const [self, boot, machine] = await Promise.all([
    readFile(selfPath),
    readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    readFirst(["/etc/machine-id", "/var/lib/dbus/machine-id"]),
  ]);
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("拿不到 uid（助手只在 Linux 上跑）");
  return { helperVersion: sha256(self), bootId: parseBootId(boot), identity: { machineIdHash: hashMachineId(machine), uid } };
}
