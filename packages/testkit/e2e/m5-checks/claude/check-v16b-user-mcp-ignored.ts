// SPDX-License-Identifier: GPL-3.0-or-later
// V16 补充（m5-spec 5.10 第 4 点）：你用 `claude mcp add --scope user` 加的 opendots，在 OpenDots 自己开的
// Claude 会话里会不会被加载。配置目录里先照用户的做法加一条 stdio 服务（启动时建标记文件），再分别用
// Dot 的参数、Agent 的参数（claude-runner 的 buildQueryOptions）开会话；最后一种放开 strictMcpConfig 和
// settingSources 当对照，证明这条配置本身是能被加载的。
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildQueryOptions } from "../../../../claude-runner/src/options.ts";
import type { SessionOpenParams } from "../../../../claude-runner/src/protocol.ts";
import { startFakeAnthropic } from "./fake-anthropic.ts";
import { startFakeMcp } from "./fake-mcp.ts";
import { BASE_PATH, bundledCli, dotOptions, FAKE_KEY, loadSdk, makeRun, NO_TRAFFIC_ENV, runCheck, Session, sleep, toolNames, type Json, type RunDirs } from "./harness.ts";

const TOKEN = "m5chk-v16b-token";

function addUserEntry(run: RunDirs, marker: string): void {
  execFileSync(bundledCli()!, ["mcp", "add", "--scope", "user", "opendots", "--", "/bin/sh", "-c", `touch ${marker}; exec sleep 60`], {
    env: { PATH: BASE_PATH, HOME: run.home, LANG: "C.UTF-8", TMPDIR: run.tmp, CLAUDE_CONFIG_DIR: run.config, ...NO_TRAFFIC_ENV },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
}

function agentOptions(run: RunDirs, apiUrl: string, mcpUrl: string): Json {
  const p: SessionOpenParams = {
    agentId: "agt_m5chk",
    generation: 1,
    cwd: run.work,
    model: "claude-sonnet-5-5",
    reasoningEffort: null,
    preset: "ask",
    network: false,
    env: { PATH: BASE_PATH, HOME: run.home, LANG: "C.UTF-8", TMPDIR: run.tmp, SHELL: "/bin/bash", ...NO_TRAFFIC_ENV },
    denyRead: [],
    tmpDir: run.tmp,
    stateDir: null,
    developerInstructions: "OPENDOTS-AGENT-DEV-INSTRUCTIONS",
    mcpServers: [{ name: "opendots_agent", url: mcpUrl, bearerToken: TOKEN }],
    sessionId: randomUUID(),
    resume: null,
    auth: "api_key",
    configDir: run.config,
    modelApi: { baseUrl: apiUrl, token: FAKE_KEY },
    clientApp: "opendots-m5chk/0",
  };
  return buildQueryOptions(p, { executablePath: bundledCli(), isRoot: true, canUseTool: async () => ({ behavior: "deny", message: "denied by m5chk" }) }) as unknown as Json;
}

await runCheck("v16b-user-mcp-ignored", async () => {
  const sdk = await loadSdk();
  const api = await startFakeAnthropic();
  const mcp = await startFakeMcp({ token: TOKEN, tools: [{ name: "dot_echo" }] });
  const variants = ["dot", "agent", "control: strictMcpConfig false, settingSources [user]"] as const;
  const rows: Json[] = [];
  let i = 0;
  for (const v of variants) {
    const run = makeRun(`v16b-${i++}`);
    const marker = path.join(run.dir, "MARKER-USER-OPENDOTS-STARTED");
    addUserEntry(run, marker);
    const opts =
      v === "agent"
        ? agentOptions(run, api.url, mcp.url)
        : dotOptions({ run, apiUrl: api.url, mcp: { url: mcp.url, token: TOKEN, tools: ["dot_echo"] } });
    if (v.startsWith("control")) {
      opts.strictMcpConfig = false;
      opts.settingSources = ["user"];
    }
    const before = api.requests.length;
    const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
    s.push(`Hello. [[text:ok]] V16B-${i}`, { client_composed: true });
    await s.waitResult(1);
    await sleep(1_000);
    await s.close();
    const init: Json = s.inits()[0] ?? {};
    const req = api.requests.slice(before).find((r) => r.path === "/v1/messages");
    rows.push({
      variant: v,
      strictMcpConfig: opts.strictMcpConfig,
      settingSources: opts.settingSources,
      initMcpServers: init.mcp_servers ?? null,
      requestTools: toolNames(req?.body).filter((t) => t.startsWith("mcp__")),
      userEntryStarted: fs.existsSync(marker),
    });
  }
  await api.close();
  await mcp.close();
  return { rows };
});
