// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { createReplay } from "./player.ts";
import { matchFrame, parseTranscript, substitute, transcriptFromSpikeLog, TranscriptError, type TranscriptEntry } from "./transcript.ts";

describe("转录格式", () => {
  it("解析：跳过空行，坏的行报出行号", () => {
    expect(parseTranscript('{"type":"note","text":"a"}\n\n{"type":"runtime_exit","code":0}\n')).toEqual([
      { type: "note", text: "a" },
      { type: "runtime_exit", code: 0 },
    ]);
    expect(() => parseTranscript("{")).toThrow("第 1 行不是 JSON");
    expect(() => parseTranscript('\n{"frame":1}')).toThrow("第 2 行缺少 type");
    expect(() => parseTranscript('{"type":"emit_inbound"}')).toThrow("缺少 frame");
    expect(() => parseTranscript('{"type":"sleep"}')).toThrow(TranscriptError);
  });

  it("matchFrame：编号占位符第一次绑定，之后必须相同", () => {
    const b = new Map<string, unknown>();
    expect(matchFrame({ id: "$id:a", method: "x" }, { id: 3, method: "x" }, b)).toEqual([]);
    expect(b.get("a")).toBe(3);
    expect(matchFrame({ id: "$id:a" }, { id: 4 }, b)).toEqual(["$.id：占位符 $id:a 应为 3，实际 4"]);
  });

  it("matchFrame：$any、多出来的字段、缺字段、数组长度、partial", () => {
    const b = new Map<string, unknown>();
    expect(matchFrame({ a: "$any" }, { a: { deep: 1 } }, b)).toEqual([]);
    expect(matchFrame({ a: 1 }, { a: 1, b: 2 }, b)).toEqual(["$.b：多出来的字段 2"]);
    expect(matchFrame({ a: 1 }, { a: 1, b: 2 }, b, true)).toEqual([]);
    expect(matchFrame({ a: 1, c: 1 }, { a: 1 }, b, true)).toEqual(["$.c：缺少"]);
    expect(matchFrame({ a: [1, 2] }, { a: [1] }, b, true)).toEqual(["$.a：数组长度应为 2，实际 1"]);
    expect(matchFrame({ a: null }, { a: 0 }, b)).toEqual(["$.a：应为 null，实际 0"]);
  });

  it("substitute：没绑定的占位符报错", () => {
    const b = new Map<string, unknown>([["x", 7]]);
    expect(substitute({ id: "$id:x", list: ["$id:x", "plain"] }, b)).toEqual({ id: 7, list: [7, "plain"] });
    expect(() => substitute({ id: "$id:y" }, b)).toThrow("还没有出现在发出的帧里");
  });

  it("spike 日志转转录：我们的请求编号换成占位符，Codex 的请求编号不换", () => {
    const log = [
      { t: 0, dir: "out", msg: { id: 1, method: "initialize", params: {} } },
      { t: 1, dir: "in", msg: { id: 1, result: {} } },
      { t: 2, dir: "in", msg: { id: 0, method: "item/tool/requestUserInput", params: {} } },
      { t: 3, dir: "out", msg: { id: 0, result: { answers: {} } } },
      { t: 4, dir: "mark", msg: "steer" },
      { t: 5, dir: "stderr", msg: "noise" },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n");
    expect(transcriptFromSpikeLog(log)).toEqual([
      { type: "expect_outbound", frame: { id: "$id:1", method: "initialize", params: {} } },
      { type: "emit_inbound", frame: { id: "$id:1", result: {} } },
      { type: "emit_inbound", frame: { id: 0, method: "item/tool/requestUserInput", params: {} } },
      { type: "expect_outbound", frame: { id: 0, result: { answers: {} } } },
      { type: "note", text: '"steer"' },
    ]);
  });
});

describe("回放的假进程", () => {
  const spec = { machine: { kind: "local" as const }, owner: { kind: "agent" as const, id: "a" }, agentId: "a", generation: 1, command: "codex", args: [], cwd: "/", env: {} };

  it("按顺序核对发出的帧，响应在对应的帧发出之后才送出", async () => {
    const entries: TranscriptEntry[] = [
      { type: "expect_outbound", frame: { id: "$id:q", method: "ping" } },
      { type: "emit_inbound", frame: { id: "$id:q", result: "pong" } },
      { type: "runtime_exit", code: 0 },
    ];
    const { player, processManager } = createReplay(entries, { chunking: "split" });
    const child = await processManager.spawn(spec);
    const got: string[] = [];
    child.onStdout((c) => got.push(c));
    await player.idle();
    expect(got).toEqual([]);
    child.write('{"id":9,"method":"ping"}\n');
    await player.done;
    expect(got.join("")).toBe('{"id":9,"result":"pong"}\n');
    expect(got).toHaveLength(2);
    expect(await child.exited).toEqual({ code: 0, signal: null });
    player.assertComplete();
  });

  it("不一致、不是 JSON、结束后多发的帧都记为失败；不一致时让进程退出", async () => {
    const { player, processManager } = createReplay([{ type: "expect_outbound", frame: { method: "a" } }]);
    const child = await processManager.spawn(spec);
    child.write('{"method":"b"}\n');
    await expect(player.done).rejects.toThrow("$.method：应为 \"a\"，实际 \"b\"");
    expect(await child.exited).toEqual({ code: null, signal: "SIGABRT" });
    expect(() => player.assertComplete()).toThrow("发出的帧不一致");

    const r2 = createReplay([]);
    const c2 = await r2.processManager.spawn(spec);
    await r2.player.done;
    c2.write("oops\n");
    c2.write('{"late":1}\n');
    expect(r2.player.failures).toEqual(["发出了不是 JSON 的一行：oops", '转录结束后又发了一帧：{"late":1}']);
  });

  it("没回放完、或者多发了帧时 assertComplete 报错", async () => {
    const { player, processManager } = createReplay([
      { type: "expect_outbound", frame: { method: "a" } },
      { type: "emit_inbound", frame: { method: "n" } },
    ]);
    await processManager.spawn(spec);
    await player.idle();
    expect(player.remaining()).toBe(2);
    expect(() => player.assertComplete()).toThrow("还有 2 个条目没有回放");
  });

  it("terminate 让进程以 SIGKILL 退出，并记下原因", async () => {
    const { player, processManager } = createReplay([{ type: "expect_outbound", frame: { method: "never" } }]);
    const child = await processManager.spawn(spec);
    await processManager.terminate(child.processId, "stop");
    expect(await child.exited).toEqual({ code: null, signal: "SIGKILL" });
    expect(player.terminated).toEqual([{ processId: "prc_replay", reason: "stop" }]);
    expect(() => child.write("{}\n")).toThrow("stdin 已关闭");
  });
});
