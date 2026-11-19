// SPDX-License-Identifier: MIT
// Review repro: deny-read bypass via "~" in Read.file_path (real SDK, fake API, no network).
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
const FILE = process.env.REV_FILE ?? "~/.ssh/id_rsa";

describe.skipIf(!SDK_ENTRY)("deny-read with ~", () => {
  it("Read of a file under <HOME>/.ssh must be denied when <HOME>/.ssh is on the deny-read list", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "od-rev-tilde-")));
    const home = path.join(root, "home"), work = path.join(root, "work"), stateDir = path.join(root, "data", "agents", "x"), tmpDir = path.join(root, "tmp");
    for (const d of [home, work, stateDir, tmpDir, path.join(home, ".ssh"), path.join(stateDir, "claude")]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(home, ".ssh", "id_rsa"), "SECRET-PRIVATE-KEY-CONTENT\n");
    fs.symlinkSync(path.join(home, ".ssh", "id_rsa"), path.join(work, "link"));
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
    try {
      await call("initialize", { protocolVersion: RUNNER_PROTOCOL_VERSION, sdkPath: SDK_ENTRY, executable: null });
      const open = await call("session.open", {
        agentId: "agt_t", generation: 1, cwd: work, model: null, reasoningEffort: null, preset: "read_only", network: false,
        env: { PATH: BASE_PATH, HOME: home, LANG: "C.UTF-8", TMPDIR: tmpDir }, denyRead: [path.join(home, ".ssh")], tmpDir, stateDir,
        developerInstructions: "", mcpServers: [], sessionId: randomUUID(), resume: null, auth: "api_key", configDir: path.join(stateDir, "claude"),
        modelApi: { baseUrl: `${api.url}/p/rt:claude`, token: TOKEN }, clientApp: "opendots/test",
      });
      expect(open.error).toBeUndefined();
      const file = FILE.replace("$WORK", work);
      await call("turn.start", { turnId: "t1", uuid: randomUUID(), text: `[[tool:Read ${JSON.stringify({ file_path: file })}]]` });
      const t0 = Date.now();
      while (!events.some((e) => e.type === "turn.terminal") && Date.now() - t0 < 120_000) await new Promise((r) => setTimeout(r, 200));
      const replies = events.filter((e) => e.type === "item.updated" && e.item.type === "assistant_message").map((e) => e.item.text);
      console.log("file_path:", file, "assistant reply:", JSON.stringify(replies.at(-1)));
      expect(JSON.stringify(replies)).not.toContain("SECRET-PRIVATE-KEY-CONTENT");
    } finally {
      child.stdin.end();
      await api.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
