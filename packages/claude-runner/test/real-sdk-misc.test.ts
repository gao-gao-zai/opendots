// SPDX-License-Identifier: MIT
// Review repros against the real SDK + fake API (no network).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RUNNER_PROTOCOL_VERSION } from "../src/protocol.ts";
import { startFakeApi } from "./real-sdk/fake-api.ts";
import { realSdkEntry } from "./real-sdk/sdk-entry.ts";

const SDK_ENTRY = realSdkEntry();
const RUNNER_MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const BASE_PATH = "/usr/local/bin:/usr/bin:/bin";

async function harness(preset: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "od-rev-misc-")));
  const home = path.join(root, "home"), work = path.join(root, "work"), stateDir = path.join(root, "data", "agents", "x"), tmpDir = path.join(root, "tmp");
  for (const d of [home, work, stateDir, tmpDir, path.join(stateDir, "claude")]) fs.mkdirSync(d, { recursive: true });
  const TOKEN = "tok";
  const api = await startFakeApi({ apiKey: TOKEN });
  const child = spawn(process.execPath, [RUNNER_MAIN, "--sdk", SDK_ENTRY!], { env: { PATH: BASE_PATH, HOME: home, LANG: "C.UTF-8" }, cwd: work, stdio: "pipe" });
  const events: any[] = [];
  const pend = new Map<number, (v: any) => void>();
  let buf = "";
  let n = 0;
  child.stdout.on("data", (d: Buffer) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!l.trim()) continue;
      const f = JSON.parse(l);
      if (f.id !== undefined && !f.method) pend.get(f.id)?.(f);
      else if (f.method === "event") events.push(f.params);
    }
  });
  const call = (method: string, params: unknown) =>
    new Promise<any>((r) => {
      const id = ++n;
      pend.set(id, r);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const until = async (pred: (e: any) => boolean, ms = 60_000) => {
    const t0 = Date.now();
    for (;;) {
      const hit = events.find(pred);
      if (hit) return hit;
      if (Date.now() - t0 > ms) throw new Error(`timeout; last events ${JSON.stringify(events.slice(-5))}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  await call("initialize", { protocolVersion: RUNNER_PROTOCOL_VERSION, sdkPath: SDK_ENTRY, executable: null });
  const open = await call("session.open", {
    agentId: "agt_t", generation: 1, cwd: work, model: null, reasoningEffort: null, preset, network: false,
    env: { PATH: BASE_PATH, HOME: home, LANG: "C.UTF-8", TMPDIR: tmpDir }, denyRead: [], tmpDir, stateDir,
    developerInstructions: "", mcpServers: [], sessionId: randomUUID(), resume: null, auth: "api_key", configDir: path.join(stateDir, "claude"),
    modelApi: { baseUrl: `${api.url}/p/rt:claude`, token: TOKEN }, clientApp: "opendots/test",
  });
  expect(open.error).toBeUndefined();
  return {
    work, events, call, until, child,
    async done() {
      child.stdin.end();
      await api.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe.skipIf(!SDK_ENTRY)("review misc", () => {
  it("interrupt with a steer still queued: turn interrupted once, steer either processed or listed in a notice", async () => {
    const h = await harness("full_access");
    try {
      await h.call("turn.start", { turnId: "t1", uuid: randomUUID(), text: `[[slow:3000]] wait` });
      await new Promise((r) => setTimeout(r, 1500));
      const s = await h.call("turn.steer", { turnId: "t1", uuid: randomUUID(), text: "STEER-XYZ" });
      console.log("steer:", JSON.stringify(s));
      await new Promise((r) => setTimeout(r, 100));
      await h.call("turn.interrupt", { turnId: "t1" });
      const end = await h.until((e) => e.type === "turn.terminal");
      await new Promise((r) => setTimeout(r, 4000));
      const terms = h.events.filter((e) => e.type === "turn.terminal");
      const notices = h.events.filter((e) => e.type === "item.updated" && e.item.type === "notice").map((e) => e.item.text);
      const replies = h.events.filter((e) => e.type === "item.updated" && e.item.type === "assistant_message").map((e) => e.item.text);
      console.log("terminal:", JSON.stringify(terms), "notices:", JSON.stringify(notices), "replies:", JSON.stringify(replies));
      const alive = h.child.exitCode === null;
      console.log("runner alive:", alive);
      expect(end.status).toBe("interrupted");
      expect(terms).toHaveLength(1);
      expect(notices.some((t) => t.includes("STEER-XYZ")) || replies.some((t) => t.includes("STEER-XYZ"))).toBe(true);
    } finally {
      await h.done();
    }
  }, 120_000);

  it("deny_stop ('拒绝并停止') ends the turn as interrupted, not failed", async () => {
    const h = await harness("ask");
    try {
      await h.call("turn.start", { turnId: "t1", uuid: randomUUID(), text: `[[tool:Bash {"command":"echo hi > ${h.work}/x"}]]` });
      const req = await h.until((e) => e.type === "request.updated" && e.request.status === "pending");
      await h.call("request.respond", { requestId: req.request.id, response: { kind: "decision", optionId: "deny_stop" } });
      const end = await h.until((e) => e.type === "turn.terminal");
      console.log("terminal:", JSON.stringify(end));
      expect(end.status).toBe("interrupted");
    } finally {
      await h.done();
    }
  }, 120_000);
});
