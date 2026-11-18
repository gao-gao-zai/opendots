// SPDX-License-Identifier: GPL-3.0-or-later
// V19、V53 补充：每轮开头的附加内容（turn-start attachment pass）在什么情况下才有东西，带 client_composed 时少了什么。
// 场景（Agent 模式，claude-runner 的参数）：第一轮让模型用 Read 读工作区子目录里的文件（子目录有 CLAUDE.md），
// 读完以后在磁盘上改这个文件，第二轮发一句中性的话；带和不带 client_composed 各跑一遍，比较第二轮第一条请求新增的内容。
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildQueryOptions } from "../../../../claude-runner/src/options.ts";
import type { SessionOpenParams } from "../../../../claude-runner/src/protocol.ts";
import { blocksOf, startFakeAnthropic, type Msg } from "./fake-anthropic.ts";
import { BASE_PATH, bundledCli, FAKE_KEY, loadSdk, makeRun, NO_TRAFFIC_ENV, runCheck, Session, writeJsonl, type Json } from "./harness.ts";

function flat(msgs: Msg[] | undefined): string[] {
  return (msgs ?? []).flatMap((m) => blocksOf(m).map((b) => `${m.role}|${b.type}|${b.type === "text" ? (b.text ?? "") : b.type === "tool_result" ? JSON.stringify(b.content) : JSON.stringify(b.input ?? "")}`));
}

await runCheck("v19-turn-start", async () => {
  const sdk = await loadSdk();
  const out: Json = {};
  for (const composed of [false, true]) {
    const run = makeRun(`v19-turnstart-${composed ? "composed" : "plain"}`);
    fs.mkdirSync(path.join(run.work, "sub"), { recursive: true });
    fs.writeFileSync(path.join(run.work, "sub", "CLAUDE.md"), "NESTED-CLAUDE-MD-RULE: always say banana.\n");
    fs.writeFileSync(path.join(run.work, "CLAUDE.md"), "ROOT-CLAUDE-MD-RULE.\n");
    const notes = path.join(run.work, "sub", "notes.txt");
    fs.writeFileSync(notes, "NOTES-VERSION-1\n");
    const api = await startFakeAnthropic();
    const p: SessionOpenParams = {
      agentId: "agt_m5chk",
      generation: 1,
      cwd: run.work,
      model: "claude-sonnet-5-5",
      reasoningEffort: null,
      preset: "workspace_write",
      network: false,
      env: { PATH: BASE_PATH, HOME: run.home, LANG: "C.UTF-8", TMPDIR: run.tmp, SHELL: "/bin/bash", ...NO_TRAFFIC_ENV },
      denyRead: [],
      tmpDir: run.tmp,
      stateDir: null,
      developerInstructions: "DEV",
      mcpServers: [],
      sessionId: randomUUID(),
      resume: null,
      auth: "api_key",
      configDir: run.config,
      modelApi: { baseUrl: api.url, token: FAKE_KEY },
      clientApp: "opendots-m5chk/0",
    };
    const opts = buildQueryOptions(p, { executablePath: bundledCli(), isRoot: true, canUseTool: async () => ({ behavior: "deny", message: "denied by m5chk" }) }) as unknown as Json;
    const s = new Session(sdk, opts, path.join(run.dir, "messages.jsonl"));
    const extra = composed ? { client_composed: true as const } : {};
    s.push(`Turn one. [[tool:Read {"file_path":"${notes}"}]]`, extra);
    await s.waitResult(1);
    const afterRead = api.messages().length;
    // 你在磁盘上改了刚读过的文件
    await new Promise((r) => setTimeout(r, 1100));
    fs.writeFileSync(notes, "NOTES-VERSION-2-EDITED-ON-DISK\n");
    s.push("Turn two, nothing special. [[text:turn-two-reply]] T2TAG", extra);
    await s.waitResult(2);
    s.push("Turn three. [[text:turn-three-reply]] T3TAG", extra);
    await s.waitResult(3);
    await s.close();
    writeJsonl(path.join(run.dir, "api.jsonl"), api.requests);
    const reqs = api.messages();
    const r1 = reqs[0];
    const rTool = reqs[1];
    const r2 = reqs.find((r) => JSON.stringify(r.body?.messages ?? []).includes("T2TAG"));
    const r3 = reqs.find((r) => JSON.stringify(r.body?.messages ?? []).includes("T3TAG"));
    const prevLen = flat(rTool?.body?.messages).length;
    out[composed ? "composed" : "plain"] = {
      requestCount: reqs.length,
      firstRequest: flat(r1?.body?.messages).map((x) => x.slice(0, 200)),
      afterReadToolResult: flat(rTool?.body?.messages).slice(flat(r1?.body?.messages).length).map((x) => x.slice(0, 300)),
      turnTwoAdded: flat(r2?.body?.messages).slice(prevLen + 1).map((x) => x.slice(0, 400)),
      turnThreeAdded: flat(r3?.body?.messages).slice(flat(r2?.body?.messages).length + 1).map((x) => x.slice(0, 400)),
      nestedClaudeMdSeen: reqs.some((r) => JSON.stringify(r.body).includes("NESTED-CLAUDE-MD-RULE")),
      rootClaudeMdSeen: reqs.some((r) => JSON.stringify(r.body).includes("ROOT-CLAUDE-MD-RULE")),
      editedContentSeen: reqs.some((r) => JSON.stringify(r.body).includes("NOTES-VERSION-2-EDITED-ON-DISK")),
      afterRead,
    };
    await api.close();
  }
  return out;
});
