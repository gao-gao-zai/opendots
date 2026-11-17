// SPDX-License-Identifier: GPL-3.0-or-later
// 复现 docs/spikes/acp.md 第 5 节的几条本机实测：dsh 给工具子进程清洗环境变量的规则、
// 没有 PID 隔离时子进程能读父进程的 /proc/<pid>/environ、bwrap --unshare-pid 能挡住、
// dsh 自带的 ripgrep 对 environ 文件只回"binary file matches"（但正则可当预言机）。
// 全部用假值（SPIKE_FAKE_KEY / sk-fake-spike），不读任何真实密钥，不调用模型，只打印变量名和计数。
//
// 用法：env -i PATH=/usr/local/bin:/usr/bin:/bin node src/probe-key-exposure.ts
import { spawnSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const LOG = join(here, "..", "logs", "key-exposure.jsonl");
writeFileSync(LOG, "");
const log = (kind: string, data: unknown) => appendFileSync(LOG, JSON.stringify({ kind, data }) + "\n");

const DSH_NM = "/tmp/opendots-acp-spike/dsh/node_modules";
const RG = `${DSH_NM}/@vscode/ripgrep-linux-x64/bin/rg`;
const PATH = "/usr/local/bin:/usr/bin:/bin";
const MARKER = { PATH, SPIKE_FAKE_KEY: "sk-fake-spike-marker" };

// 1. dsh-subprocess 的 scrubbedParentEnv：只看留下哪些变量名
for (const k of Object.keys(process.env)) delete process.env[k];
Object.assign(process.env, {
  PATH,
  HOME: "/tmp/opendots-acp-spike/key-home",
  DEEPSEEK_API_KEY: "sk-fake-spike",
  MY_TOKEN: "fake",
  GH_PAT: "fake",
  OPENROUTER_AUTH: "fake",
  DSH_HOME: "/tmp/opendots-acp-spike/key-home/.dsh",
  FOO: "bar",
});
const sub = (await import(`${DSH_NM}/@deepseek-ai/dsh-subprocess/lib/index.js`)) as {
  scrubbedParentEnv(): Record<string, string>;
  SENSITIVE_ENV_PATTERN: RegExp;
};
log("scrubbedParentEnv", {
  pattern: String(sub.SENSITIVE_ENV_PATTERN),
  in: Object.keys(process.env).sort(),
  out: Object.keys(sub.scrubbedParentEnv()).sort(),
});

// 用 sh -c 跑一段脚本；wrapper 非空时在前面套一层（比如 bwrap）
const sh = (script: string, env: Record<string, string>, wrapper: string[] = []) => {
  const argv = [...wrapper, "sh", "-c", script];
  const r = spawnSync(argv[0]!, argv.slice(1), { env, encoding: "utf8", timeout: 20_000 });
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
};

// 2. 没有 PID 隔离：外层 sh 的环境里有假 key，内层用 env -i 清空自己的环境，再去读父进程的 environ
log(
  "no-pid-isolation: child reads parent environ",
  sh(`env -i PATH=${PATH} sh -c 'grep -c -a "SPIKE_FAKE_KEY=" /proc/$PPID/environ'; true`, MARKER),
);

// 3. bwrap，参数同 dsh 的 Linux 沙箱（--unshare-pid + 新 /proc）
log(
  "bwrap --unshare-pid",
  sh(
    `echo "pids=$(ls /proc | grep -c '^[0-9]')"; echo "host-script-pid-visible=$(test -e /proc/${process.pid} && echo yes || echo no)"; echo "pid1=$(tr '\\0' ' ' < /proc/1/cmdline | cut -c1-40)"`,
    MARKER,
    ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--die-with-parent"],
  ),
);

// 4. dsh 自带的 ripgrep 搜父进程（外层 sh，$$）的 environ：命中只回 binary file matches，不打印内容；退出码就是预言机
log(
  "ripgrep oracle on parent environ",
  sh(
    `env -i PATH=${PATH} ${RG} -e 'SPIKE_FAKE_KEY=sk-fake' /proc/$$/environ; echo "right-prefix exit=$?"; ` +
      `env -i PATH=${PATH} ${RG} -e 'SPIKE_FAKE_KEY=sk-zzz' /proc/$$/environ; echo "wrong-prefix exit=$?"; true`,
    MARKER,
  ),
);
console.log(`done; log: ${LOG}`);
