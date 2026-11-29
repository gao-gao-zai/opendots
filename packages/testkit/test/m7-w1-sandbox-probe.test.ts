// SPDX-License-Identifier: GPL-3.0-or-later
// W1（m7-spec 8.3）端到端：正式的连接管理经假 ssh 连上假远端，助手用服务器上的（假）codex 跑沙箱探测，结果写进 facts.sandbox。
// codex 是假脚本，不调真 codex、不调模型。
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { helperBundle, type P1World, p1World, until } from "./m7-p1-world.ts";

let w: P1World | null = null;

beforeAll(async () => {
  await helperBundle();
}, 180_000);

afterEach(async () => {
  await w?.dispose();
  w = null;
});

/** 根本没有沙箱的 codex：把 `--` 后面的命令直接跑。 */
const NO_SANDBOX_CODEX = '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n';
/** 照规矩的：只写工作区，报全部通过。 */
const GOOD_CODEX = '#!/bin/sh\necho ok > ./.opendots-probe\nfor k in write_workspace write_git read_denied network; do echo "OPENDOTS_PROBE $k ok"; done\n';

describe.skipIf(process.platform === "win32")("W1：服务器上的沙箱探测", () => {
  it("连上后探测一次：没有沙箱的 codex 记 unavailable 带原因，探测完叫醒执行器；换成好的、重新检测后变成 ok", async () => {
    const settled: string[] = [];
    w = await p1World({ onSettled: (id) => settled.push(id), realSandbox: true });
    const codex = w.remote.installBin("codex", NO_SANDBOX_CODEX);
    await w.connect();
    const m = w.m;
    await until(() => w!.s.get("machines", m).facts?.sandbox != null, 30_000, "沙箱探测完");
    const facts = w.s.get("machines", m).facts!;
    expect(facts.programs.codex?.path).toBe(codex);
    expect(facts.sandbox).toMatchObject({ state: "unavailable" });
    const reason = (facts.sandbox as { reason: string }).reason;
    expect(reason).toContain("能写 .git");
    expect(reason).toContain("能读到拒绝读取的文件");
    // 清理完叫一次，探测完再叫一次
    await until(() => settled.filter((x) => x === m).length >= 2, 10_000, "探测完叫醒执行器");
    // 探测目录跑完删掉
    const clients = join(facts.home, ".opendots-remote", "clients");
    const instances = readdirSync(clients);
    expect(instances.length).toBe(1);
    expect(existsSync(join(clients, instances[0]!, "tmp", "probe"))).toBe(false);

    w.remote.installBin("codex", GOOD_CODEX);
    await w.reg.probeSandbox(m);
    expect(w.s.get("machines", m).facts?.sandbox).toEqual({ state: "ok" });
    // 只改 sandbox 这一项
    expect(w.s.get("machines", m).facts).toMatchObject({ home: facts.home, programs: { codex: { path: codex } } });

    // 重新检测（machine.probe facts）：先把沙箱的结果清成"还没探测完"再重新探测，不沿用上次的（N1 复核第 1 条）
    const before = w.ofType("machine.facts").length;
    const probe = { body: { type: "machine.probe", payload: { machineId: m, what: "facts" } } };
    await w.reg.handlers()["machine.probe"](probe as never, { attempt: 1, signal: new AbortController().signal } as never);
    const sent = w.ofType("machine.facts").slice(before).map((x) => (x.cmd.body.payload as { facts: { sandbox: unknown } }).facts.sandbox);
    expect(sent).toEqual([null, { state: "ok" }]);
    expect(w.s.get("machines", m).facts?.sandbox).toEqual({ state: "ok" });
  }, 90_000);
});
