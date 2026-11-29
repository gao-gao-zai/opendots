// SPDX-License-Identifier: GPL-3.0-or-later
// 助手的入口（打成单文件 remote-helper.mjs，在服务器上由 run.sh exec）。只做入口：无条件运行，不判断"是不是主模块"。
// 命令行：node helper.mjs <实例编号> <随机数>（helperArgv）。stdout 先是一行握手行，之后全是帧；日志走 stderr。
import { readHelperFacts } from "./facts.ts";
import { Helper, type ShutdownReason } from "./helper.ts";

const log = (line: string): void => {
  process.stderr.write(`[opendots-helper] ${line}\n`);
};

function exitCode(r: ShutdownReason): number {
  return r.kind === "eof" || r.kind === "signal" ? 0 : 1;
}

async function main(): Promise<void> {
  const [instanceId, nonce] = process.argv.slice(2);
  const self = process.argv[1];
  if (instanceId === undefined || nonce === undefined || self === undefined) {
    log("用法：helper.mjs <实例编号> <随机数>");
    process.exit(2);
  }
  let helper: Helper;
  try {
    helper = new Helper({
      instanceId,
      nonce,
      input: process.stdin,
      output: process.stdout,
      log,
      facts: () => readHelperFacts(self),
    });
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
