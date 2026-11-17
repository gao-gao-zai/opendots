// SPDX-License-Identifier: GPL-3.0-or-later
// 审查发现的问题（B 块），审查人写的测试原样保留。
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { AgentRuntime } from "@opendots/contracts";
import { installAcpRuntime, type SpawnInstall } from "./acp-install.ts";
import { ACP_REGISTRY_URL, type FetchLike } from "./acp-registry.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rv-b-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const rt = () =>
  AgentRuntime.parse({
    id: "rt_1",
    kind: "acp",
    name: "x",
    source: "registry",
    enabled: false,
    accountId: "acc:test",
    launch: { command: "agent", registryId: "fast-agent", registryVersion: "0.10.1" },
    status: { state: "unknown" },
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
  });
const reg = { version: "1", agents: [{ id: "fast-agent", name: "fa", version: "0.10.1", distribution: { uvx: { package: "fast-agent-acp==0.10.1" } } }] };
const fetch: FetchLike = async (url) => {
  expect(url).toBe(ACP_REGISTRY_URL);
  return { ok: true, status: 200, json: async () => reg, arrayBuffer: async () => new ArrayBuffer(0) };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("two concurrent installs of the same uvx entry: a reported-ok install must still exist", async () => {
  let n = 0;
  // fake uv: 1st install succeeds after 50 ms; 2nd (started 10 ms later) fails after 100 ms
  const uv: SpawnInstall = async (_c, args, o) => {
    if (args[0] === "--version") return { code: 0, stdout: "uv 0.9", stderr: "" };
    const me = ++n;
    await sleep(me === 1 ? 50 : 100);
    if (me === 2) return { code: 2, stdout: "", stderr: "error: failed" };
    await mkdir(o.env!.UV_TOOL_BIN_DIR!, { recursive: true });
    await writeFile(join(o.env!.UV_TOOL_BIN_DIR!, "fast-agent-acp"), "#!/bin/sh\n");
    return { code: 0, stdout: "", stderr: "" };
  };
  const deps = { dataDir: dir, npm: { command: "node", args: [] }, fetch, spawnInstall: uv, log: () => {}, platform: "linux" as const, arch: "x64", libc: "glibc" as const };
  const a = installAcpRuntime(rt(), deps);
  await sleep(10);
  const b = installAcpRuntime(rt(), deps);
  const [ra, rb] = await Promise.all([a, b]);
  expect(ra.ok).toBe(true);
  expect(rb.ok).toBe(false);
  expect(existsSync(ra.launch!.command!)).toBe(true);
});
