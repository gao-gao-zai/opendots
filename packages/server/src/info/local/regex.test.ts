// SPDX-License-Identifier: GPL-3.0-or-later
// grep 的正则 worker（regex.ts）：名额从起 worker 占到它退出；等名额的时间不算进时限；超时、关闭都还名额。
import { afterEach, describe, expect, it } from "vitest";
import { WorkerSlots } from "../worker-run.ts";
import { RegexRunner } from "./regex.ts";

const runners: RegexRunner[] = [];
afterEach(async () => {
  for (const r of runners.splice(0)) await r.close();
});

function runner(slots: WorkerSlots, timeoutMs = 2000): RegexRunner {
  const r = new RegexRunner({ timeoutMs, slots });
  runners.push(r);
  return r;
}

/** 等到名额用量变成 n（worker 退出是异步的）。 */
async function inUse(slots: WorkerSlots, n: number): Promise<void> {
  for (let i = 0; i < 400 && slots.inUse !== n; i++) await new Promise((r) => setTimeout(r, 5));
  expect(slots.inUse).toBe(n);
}

describe("RegexRunner 的 worker 名额", () => {
  it("一个 runner 占一个名额，跑完多个文件都用同一个；关掉之后还回去", async () => {
    const slots = new WorkerSlots(2);
    const r = runner(slots);
    expect(await r.run("b+", "a\nbb\nc\nb", 10)).toEqual({ kind: "hits", lines: [1, 3] });
    expect(await r.run("c", "a\nc", 10)).toEqual({ kind: "hits", lines: [1] });
    expect(slots.inUse).toBe(1);
    await r.close();
    await inUse(slots, 0);
    expect(await r.run("a", "a", 10)).toEqual({ kind: "error", message: "已关闭" });
  });

  it("名额用完时等着，前一个关掉才起；等的时候被中止返回 timeout，不占名额", async () => {
    const slots = new WorkerSlots(1);
    const a = runner(slots);
    const b = runner(slots);
    expect(await a.run("x", "x", 10)).toMatchObject({ kind: "hits" });
    let done = false;
    const waiting = b.run("y", "y", 10).then((o) => ((done = true), o));
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toBe(false);
    // 等名额的时候再调一次：上一个还没跑完
    expect(await b.run("y", "y", 10)).toEqual({ kind: "error", message: "上一个文件还没跑完" });
    await a.close();
    expect(await waiting).toEqual({ kind: "hits", lines: [0] });

    const c = runner(slots);
    const abort = new AbortController();
    const pending = c.run("z", "z", 10, abort.signal);
    abort.abort();
    expect(await pending).toEqual({ kind: "timeout" });
    await b.close();
    await inUse(slots, 0);
  });

  it("超时结束 worker 时还名额，下一个文件重新拿", async () => {
    const slots = new WorkerSlots(1);
    const r = runner(slots, 1000);
    expect(await r.run("(a+)+$", `${"a".repeat(40)}!`, 10)).toEqual({ kind: "timeout" });
    await inUse(slots, 0);
    expect(await r.run("a", "a", 10)).toEqual({ kind: "hits", lines: [0] });
    expect(slots.inUse).toBe(1);
  });
});
