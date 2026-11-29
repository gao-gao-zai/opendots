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

/** 在 fields（[位置, 文字]）里找密钥值；有就抛 LocalSecretInRemoteSpawnError。 */
function assertNoneIn(fields: readonly [string, string][], secrets: Iterable<LocalSecret>): void {
  const names = new Set<string>();
  const where = new Set<string>();
  for (const s of secrets) {
    if (s.value.length < TRIPWIRE_MIN_LENGTH) continue;
    for (const [label, text] of fields) {
      if (!text.includes(s.value)) continue;
      names.add(s.name);
      where.add(label);
    }
  }
  if (names.size > 0) throw new LocalSecretInRemoteSpawnError([...names].sort(), [...where]);
}

function envFields(env: Readonly<Record<string, string>>, prefix: string): [string, string][] {
  return Object.entries(env).flatMap(([k, v]): [string, string][] => [
    [`${prefix}环境变量名`, k],
    [`${prefix}环境变量 ${k}`, v],
  ]);
}

/** 查一遍；有就抛 LocalSecretInRemoteSpawnError。 */
export function assertNoLocalSecrets(spec: Pick<SpawnSpec, "command" | "args" | "cwd" | "env">, secrets: Iterable<LocalSecret>): void {
  assertNoneIn(
    [["命令", spec.command], ["工作目录", spec.cwd], ...spec.args.map((a, i): [string, string] => [`第 ${i + 1} 个参数`, a]), ...envFields(spec.env, "")],
    secrets,
  );
}

/**
 * 不经 proc.spawn、由本机拼好交给服务器上的进程的环境（A2 复核第 2 条）：runner 的 session.open、probe 里给 claude 的 env，
 * 装 SDK 的 claude.installSdk 的 env 和要继承的名字。查的是本机拼的原始 env（runnerProcessEnv 过滤之前的）。
 * `what` 写进位置（"session.open 的环境变量 X"）。
 */
export function assertNoLocalSecretsInEnv(
  env: Readonly<Record<string, string>>,
  secrets: Iterable<LocalSecret>,
  what: string,
  names: readonly string[] = [],
): void {
  assertNoneIn([...envFields(env, `${what} 的`), ...names.map((n): [string, string] => [`${what} 要继承的变量名`, n])], secrets);
}
