// SPDX-License-Identifier: GPL-3.0-or-later
// 用真的 codex app-server 打开一个工作区可写的会话（只 thread/start，不开轮次，不调模型），
// 核对 D-170：Codex 回报 /tmp 只读（excludeSlashTmp: true），app-server 的 TMPDIR 是私有目录。
// 用法：OPENDOTS_E2E_REAL_CODEX=1 node packages/testkit/e2e/real-codex-slash-tmp-probe.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexDriver } from "@opendots/adapter-codex";
import { codexBaseEnv } from "@opendots/server";
import { localProcessManager } from "../../server/src/workspace/process.ts";
import { agentTmpDir, ensureDir } from "../../server/src/runtime/tmp.ts";
import { makeRepo } from "../src/index.ts";

if (process.env.OPENDOTS_E2E_REAL_CODEX !== "1") {
  console.error("要用真的 Codex，设 OPENDOTS_E2E_REAL_CODEX=1 再跑。");
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), "od-slash-tmp-probe-"));
const pm = localProcessManager();
const spawned: number[] = [];
const processManager = {
  ...pm,
  spawn: async (spec: Parameters<typeof pm.spawn>[0]) => {
    const child = await pm.spawn(spec);
    spawned.push(child.pid);
    return child;
  },
};
const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG, USER: process.env.USER, TMPDIR: "/tmp" };
const driver = createCodexDriver({
  machine: { kind: "local" },
  processManager,
  codexBinary: "codex",
  codexHome: null,
  platform: process.platform,
  windowsSandbox: null,
  baseEnv: codexBaseEnv(env, process.platform),
});
let failed = false;
try {
  const cwd = makeRepo(join(root, "repo"), { "README.md": "# probe\n" });
  const tmpDir = agentTmpDir(join(root, "data", "tmp"), process.platform, "ag_probe", "workspace_write")!;
  await ensureDir(tmpDir);
  const session = await driver.openSession({
    agentId: "ag_probe",
    generation: 1,
    cwd,
    model: null,
    reasoningEffort: null,
    preset: "workspace_write",
    network: false,
    env: {},
    denyRead: [],
    tmpDir,
    developerInstructions: "",
    mcpServers: [],
    resume: null,
  });
  // 打开会话时适配器已经核对过沙箱（不一致会直接报错），这里再看一下进程的环境。
  const environ = readFileSync(`/proc/${spawned[0]}/environ`, "utf8").split("\0");
  const tmp = environ.find((l) => l.startsWith("TMPDIR="));
  console.log(JSON.stringify({ opened: true, nativeThreadId: session.nativeThreadId, appServerTmpdir: tmp, expected: `TMPDIR=${tmpDir}` }));
  if (tmp !== `TMPDIR=${tmpDir}`) failed = true;
  await session.close();
} catch (e) {
  failed = true;
  console.error("失败：", e);
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
