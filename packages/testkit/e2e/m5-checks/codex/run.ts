// SPDX-License-Identifier: GPL-3.0-or-later
// 0 核对（m5-spec 14、12.3、17.1）Codex 部分的入口：
//   node packages/testkit/e2e/m5-checks/codex/run.ts [--only V1,V3] [--full] [--out /tmp/m5chk-out]
// 不在网络命名空间里时，自己用 `unshare -rn` 重新起一遍（只有 lo，起来后先把 lo 拉起）；建不了命名空间就停，不跑。
// 真的 codex 只经 app-server（stdio）和 `features list`、`debug models`、`mcp add/list/get`、`login`（假密钥）、
// `login status`、`--help`、`--version` 这几个子命令；不用 codex exec。模型请求都到本机的假 Responses 服务（fake-responses.ts）。
// 每项一个临时目录（OPENDOTS_M5CHK_ROOT 下，必须是 /tmp/m5chk-*），里面有临时 HOME、CODEX_HOME、TMPDIR；不读你的 ~/.codex。
// 结果写成 JSON（每项一个文件）和 summary.json。结论见 docs/spikes/m5-checks.md 的 Codex 部分。
// 关键结论的可选测试：codex-checks.offline.test.ts（npx vitest run --config packages/testkit/e2e/m5-checks/codex/vitest.config.ts）。
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertOffline } from "./app-server.ts";
import { CHECKS } from "./checks.ts";
import { writeJson } from "./util.ts";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};

if (process.env.OPENDOTS_M5CHK_IN_NETNS !== "1") {
  const self = fileURLToPath(import.meta.url);
  const probe = spawnSync("unshare", ["-rn", "sh", "-c", "ip link set lo up"], { stdio: "ignore" });
  if (probe.status !== 0) {
    console.error("建不了没有网络的命名空间（unshare -rn），停下，不跑真的 codex。");
    process.exit(3);
  }
  const root = process.env.OPENDOTS_M5CHK_ROOT ?? `/tmp/m5chk-codex-${Date.now()}`;
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: join(root, "runner-home"),
    LANG: "C.UTF-8",
    OPENDOTS_M5CHK_IN_NETNS: "1",
    OPENDOTS_M5CHK_ROOT: root,
  };
  mkdirSync(env.HOME!, { recursive: true });
  const r = spawnSync("unshare", ["-rn", "sh", "-c", 'ip link set lo up && exec "$@"', "sh", process.execPath, self, ...args], { stdio: "inherit", env });
  process.exit(r.status ?? 1);
}

assertOffline();
const only = opt("--only")?.split(",").map((s) => s.trim().toUpperCase());
const out = opt("--out") ?? join(process.env.OPENDOTS_M5CHK_ROOT ?? "/tmp/m5chk-out", "results");
if (!out.startsWith("/tmp/m5chk-")) throw new Error("--out 必须在 /tmp/m5chk-* 下");
const full = flag("--full");
const summary: Record<string, unknown> = {};
for (const c of CHECKS) {
  if (only && !only.includes(c.id)) continue;
  const t0 = Date.now();
  process.stderr.write(`[m5chk] ${c.id} …\n`);
  try {
    const result = await c.run({ full, out });
    summary[c.id] = { ok: true, ms: Date.now() - t0, result };
    writeJson(join(out, `${c.id}.json`), result);
  } catch (e) {
    summary[c.id] = { ok: false, ms: Date.now() - t0, error: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) };
    process.stderr.write(`[m5chk] ${c.id} 出错：${String(e)}\n`);
  }
}
writeJson(join(out, "summary.json"), summary);
process.stderr.write(`[m5chk] 结果在 ${out}\n`);
