// SPDX-License-Identifier: GPL-3.0-or-later
// 审查发现的问题（B 块），审查人写的测试原样保留。
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { probeAcpRuntime, defaultProbeEnv } from "./probe.ts";
import { genericRuntime } from "./testing/harness.ts";

const AGENT = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" });
writeFileSync(process.argv[2], String(gc.pid));
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const m = JSON.parse(line);
    if (m.method === "initialize") setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } }) + "\\n"), 800); // give the grandchild time to install its SIGTERM handler
  }
});
`;

let dir = "";
let gcPid = 0;
afterEach(async () => {
  if (gcPid) {
    try {
      process.kill(gcPid, "SIGKILL");
    } catch {}
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it("probe leaves no process of the agent's tree alive (invariant 15)", async () => {
  dir = await mkdtemp(join(tmpdir(), "rv-b-probe-"));
  const script = join(dir, "agent.mjs");
  const pidFile = join(dir, "gc.pid");
  await writeFile(script, AGENT);
  const runtime = genericRuntime({ command: process.execPath, args: [script, pidFile] });
  const r = await probeAcpRuntime({ runtime, tmpRoot: dir, probeEnv: defaultProbeEnv() });
  expect(r.state).toBe("ready");
  gcPid = Number(await readFile(pidFile, "utf8"));
  await new Promise((res) => setTimeout(res, 4000)); // longer than stopProbe's 3 s grace
  expect(alive(gcPid)).toBe(false);
}, 20_000);
