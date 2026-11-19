// SPDX-License-Identifier: GPL-3.0-or-later
// V33（m5-spec 17.1、5.10）：dsh 读不读"用户级"的 MCP 配置。用户把 opendots 加进 ~/.dsh/cordis.patch.yml 以后，
// OpenDots 自己起的 dsh 智能体会不会也看到它。
// 做法：临时 HOME 的 ~/.dsh/cordis.patch.yml 里放一条 stdio 的 MCP（启动时建一个标记文件）；
//   - default：只设 HOME，像用户自己在终端里跑 dsh；
//   - opendots：照 adapter-acp 的 launch.ts，DSH_HOME、DSH_AGENTS_HOME 指向私有目录，加 --patch；
//     私有目录自己的 cordis.patch.yml 里放另一条（对照，证明这种启动方式下 MCP 确实会启动）。
// 每种只发 ACP 的 initialize、session/new，不发 prompt，不调模型。必须在没有外网的网络命名空间里跑。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DSH_PATCH_FILE, dshPatchYaml, dshPermissionMode } from "../../../../adapter-acp/src/dsh.ts";
import { BASE_PATH, runCheck, safeRm, sleep } from "./harness.ts";

export const DSH_BIN = process.env.OPENDOTS_DSH_BIN ?? "/tmp/opendots-acp-spike/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js";
const ROOT = "/tmp/m5chk-dsh-v33";

function mcpEntryYaml(id: string, serverName: string, marker: string): string {
  return [
    "- insert:",
    `    - id: ${id}`,
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    `        serverName: ${serverName}`,
    "        transport: stdio",
    "        command: /bin/sh",
    `        args: ['-c', 'touch ${marker}; exec sleep 60']`,
    "",
  ].join("\n");
}

interface BootResult {
  initialize: boolean;
  sessionNew: boolean;
  stderrTail: string;
}

/** 起 dsh --profile acp，发 initialize 和 session/new，等 MCP 有机会启动，然后杀掉。 */
async function boot(args: string[], env: Record<string, string>, cwd: string, sessionCwd: string, waitMarker: string): Promise<BootResult> {
  const child = spawn(process.execPath, [DSH_BIN, "--profile", "acp", ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (err += String(d)));
  const replied = (id: number): boolean =>
    out
      .split("\n")
      .filter(Boolean)
      .some((l) => {
        try {
          const j = JSON.parse(l) as { id?: number; result?: unknown };
          return j.id === id && j.result !== undefined;
        } catch {
          return false;
        }
      });
  const until = async (ok: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (ok()) return true;
      await sleep(200);
    }
    return ok();
  };
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`);
  const initialize = await until(() => replied(1), 30_000);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: sessionCwd, mcpServers: [] } })}\n`);
  const sessionNew = await until(() => replied(2), 30_000);
  // 对照标记出现（或最多 10 秒）后再多等 2 秒，给另一条也留出启动时间
  await until(() => fs.existsSync(waitMarker), 10_000);
  await sleep(2_000);
  child.kill("SIGTERM");
  await sleep(1_500);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  return { initialize, sessionNew, stderrTail: err.slice(-600) };
}

await runCheck("v33-dsh-user-mcp", async () => {
  if (!fs.existsSync(DSH_BIN)) throw new Error(`dsh not found at ${DSH_BIN}`);
  safeRm(ROOT);
  const home = path.join(ROOT, "home");
  const userCwd = path.join(ROOT, "user-cwd");
  const state = path.join(ROOT, "state");
  const agentHome = path.join(state, "home");
  const launch = path.join(state, "launch");
  for (const d of [path.join(home, ".dsh"), userCwd, agentHome, launch]) fs.mkdirSync(d, { recursive: true });
  const userMarker = path.join(ROOT, "MARKER-USER-MCP-STARTED");
  const controlMarker = path.join(ROOT, "MARKER-PRIVATE-HOME-MCP-STARTED");
  fs.writeFileSync(path.join(home, ".dsh", "cordis.patch.yml"), mcpEntryYaml("mcp-user-opendots", "opendots", userMarker));
  const patch = path.join(agentHome, DSH_PATCH_FILE);
  fs.writeFileSync(patch, dshPatchYaml("workspace_write"));
  fs.writeFileSync(path.join(agentHome, "cordis.patch.yml"), mcpEntryYaml("mcp-private-control", "control", controlMarker));
  const base = { PATH: BASE_PATH, HOME: home, LANG: "C.UTF-8", DSH_TELEMETRY_DISABLED: "1" };

  const clear = (): void => {
    for (const m of [userMarker, controlMarker]) fs.rmSync(m, { force: true });
  };

  clear();
  const d = await boot([], base, userCwd, userCwd, userMarker);
  const defaultHome = { ...d, userEntryStarted: fs.existsSync(userMarker) };

  clear();
  const o = await boot(
    ["--patch", patch],
    { ...base, DSH_HOME: agentHome, DSH_AGENTS_HOME: agentHome, DSH_PERMISSION_MODE: dshPermissionMode("workspace_write") },
    launch,
    userCwd,
    controlMarker,
  );
  const opendotsLaunch = { ...o, userEntryStarted: fs.existsSync(userMarker), privateHomeEntryStarted: fs.existsSync(controlMarker) };
  clear();
  return { dshBin: DSH_BIN, defaultHome, opendotsLaunch };
});
