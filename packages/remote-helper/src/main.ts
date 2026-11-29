// SPDX-License-Identifier: GPL-3.0-or-later
// 助手的入口（打成单文件 remote-helper.mjs，在服务器上由 run.sh exec）。只做入口：无条件运行，不判断"是不是主模块"。
// 命令行：node helper.mjs <实例编号> <随机数>（helperArgv）。stdout 先是一行握手行，之后全是帧；日志走 stderr。
// 根目录 `~/.opendots-remote` 从助手自己的位置 `<根>/bin/<助手版本>/helper.mjs` 倒推（3.4）；
// 测试从别处跑时在最后多给一个参数：根目录的绝对路径。
import { resolve } from "node:path";
import { readHelperFacts } from "./facts.ts";
import type { Helper, ShutdownReason } from "./helper.ts";
import { rootFromHelperPath } from "./proc/layout.ts";
import { isCanonicalPosixPath } from "./protocol/schema.ts";
import { createHelperRuntime } from "./runtime.ts";

const log = (line: string): void => {
  process.stderr.write(`[opendots-helper] ${line}\n`);
};

function exitCode(r: ShutdownReason): number {
  return r.kind === "eof" || r.kind === "signal" ? 0 : 1;
}

async function main(): Promise<void> {
  const [instanceId, nonce, rootArg] = process.argv.slice(2);
  const self = process.argv[1];
  if (instanceId === undefined || nonce === undefined || self === undefined) {
    log("用法：helper.mjs <实例编号> <随机数>");
    process.exit(2);
  }
  const root = rootArg ?? rootFromHelperPath(resolve(self));
  if (root === null || !isCanonicalPosixPath(root)) {
    log("助手不在 <根>/bin/<助手版本>/ 下面，也没给根目录");
    process.exit(2);
  }
  let helper: Helper;
  try {
    ({ helper } = createHelperRuntime({
      root,
      instanceId,
      nonce,
      input: process.stdin,
      output: process.stdout,
      log,
      facts: () => readHelperFacts(self),
    }));
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  for (const sig of ["SIGHUP", "SIGTERM"] as const) process.on(sig, () => helper.stop(sig));
  const reason = await helper.done;
  log(`结束：${reason.kind}${"message" in reason ? ` ${reason.message}` : ""}`);
  process.stdin.destroy();
  const code = exitCode(reason);
  // 等 stdout 里剩下的写完（断线时写不出去，最多等 2 秒）
  const t = setTimeout(() => process.exit(code), 2000);
  t.unref();
  process.stdout.write("", () => process.exit(code));
}

void main();
