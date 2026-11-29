// SPDX-License-Identifier: GPL-3.0-or-later
// 本机密钥的绊线（m7-spec 8.4 末条）：服务器上起的进程，本机拼进去的那部分（命令、参数、工作目录、环境变量的名字和值）里
// 出现本机密钥库里任何一个密钥的值，直接拒绝启动，日志只记密钥的名字、出现在哪个变量里，不记值。
// 只查本机拼的部分，不查助手在服务器上从登录环境里填的值（本机和服务器用同一个密钥时，远端进程不会每次被误拦）。
// 这里不碰本机的 fs、child_process、path（12.4 第 5 条）。
import type { SpawnSpec } from "@opendots/contracts";

/** 太短的值不比（照 secrets/redact.ts 的 SECRET_MIN_LENGTH：短值误报太多，也不是真的密钥）。 */
export const TRIPWIRE_MIN_LENGTH = 8;

export interface LocalSecret {
  name: string;
  value: string;
}

/** 远端启动参数里混进了本机密钥。message 只带密钥名和位置。 */
export class LocalSecretInRemoteSpawnError extends Error {
  readonly secretNames: readonly string[];
  constructor(secretNames: readonly string[], where: readonly string[]) {
    super(`远端启动参数里混进了本机密钥（${secretNames.join("、")}，在 ${where.join("、")}），没有启动`);
    this.name = "LocalSecretInRemoteSpawnError";
    this.secretNames = secretNames;
  }
}

/** 查一遍；有就抛 LocalSecretInRemoteSpawnError。 */
export function assertNoLocalSecrets(spec: Pick<SpawnSpec, "command" | "args" | "cwd" | "env">, secrets: Iterable<LocalSecret>): void {
  const fields: [string, string][] = [
    ["命令", spec.command],
    ["工作目录", spec.cwd],
    ...spec.args.map((a, i): [string, string] => [`第 ${i + 1} 个参数`, a]),
    ...Object.entries(spec.env).flatMap(([k, v]): [string, string][] => [
      [`环境变量名 ${k}`, k],
      [`环境变量 ${k}`, v],
    ]),
  ];
  const names = new Set<string>();
  const where = new Set<string>();
  for (const s of secrets) {
    if (s.value.length < TRIPWIRE_MIN_LENGTH) continue;
    for (const [label, text] of fields) {
      if (!text.includes(s.value)) continue;
      names.add(s.name);
      where.add(label.startsWith("环境变量名 ") ? "环境变量名" : label);
    }
  }
  if (names.size > 0) throw new LocalSecretInRemoteSpawnError([...names].sort(), [...where]);
}
