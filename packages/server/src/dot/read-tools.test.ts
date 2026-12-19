// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { CLAUDE_RUNTIME_ID, codexCapabilities, remoteRuntimeId, type Item } from "@opendots/contracts";
import { builtinRuntime } from "@opendots/core";
import { PAGE_CHARS, agentList, agentRead, capabilities, workOrderRead, workspaceRead, type ReadToolContext } from "./read-tools.ts";
import { toolCommand } from "./tools.ts";
import { fx } from "../store/fixtures.ts";
import { sampleFacts } from "../remote/test-fixtures.ts";
import { createDotEnv, type DotEnv } from "./testing/faux.ts";

let env: DotEnv;
beforeEach(async () => {
  env = await createDotEnv();
});
afterEach(async () => {
  await env.manager.stop();
});

function ctx(): ReadToolContext {
  return {
    store: env.host.store,
    dot: env.host.dot(env.dotId),
    role: "specialist",
    nonce: "n0nce",
    nowMs: env.host.clock.nowMs(),
    workspaceRead: async () => "结构",
    docDiff: async (_a, path) => ({ text: `--- a/${path}\n+++ b/${path}\n+新的一行`, nextOffset: null }),
    readTextFile: async (path) => `汇报全文 ${path}`,
  };
}

function spawn(title: string, dotId = env.dotId): string {
  const body = toolCommand("agent_spawn", dotId, { title, brief: "b", workspaceId: "ws_1", preset: "read_only" });
  const out = env.host.run(body.type, body.payload);
  if (out.status !== "accepted") throw new Error(out.message);
  return (out.result as { agentId: string }).agentId;
}

function putItems(agentId: string, rows: Partial<Item>[]): void {
  env.host.mutate((d) => {
    rows.forEach((r, i) => {
      d.put("items", {
        id: `it_${agentId}_${i}`,
        agentId,
        turnId: null,
        ordinal: i,
        type: "assistant_message",
        status: "completed",
        nativeId: null,
        text: null,
        command: null,
        cwd: null,
        exitCode: null,
        outputTail: null,
        outputFile: null,
        files: null,
        requestId: null,
        createdAt: d.now,
        updatedAt: d.now,
        tool: null,
        ...r,
      });
    });
  });
}

// 系统提示词的测试挪到了 prompt-e1.test.ts（M1 的"现状"并进了状态板，m2-spec 3.3）。

describe("查询类工具（3.5）", () => {
  test("agent_list 默认不列归档的，只列自己的", () => {
    const a = spawn("读代码");
    expect(agentList(ctx(), {})).toContain(`${a} [queued] 读代码`);
    expect(agentList(ctx(), { status: "running" })).toBe("没有符合条件的 Agent。");
  });

  test("agent_read messages 分页：每页不超过 3 万字，游标接着读", async () => {
    const a = spawn("写很多");
    const long = "字".repeat(4000);
    putItems(a, Array.from({ length: 20 }, (_, i) => ({ type: i % 2 === 0 ? "user_message" : "assistant_message", text: `${i}:${long}` })));
    const p1 = await agentRead(ctx(), { agentId: a, what: "messages" });
    expect(p1.startsWith(`<<od:n0nce:item source=agent kind=messages agent=${a}>>`)).toBe(true);
    expect(p1.length).toBeLessThan(PAGE_CHARS + 500);
    const cursor = /cursor="([^"]+)"/.exec(p1)![1]!;
    const p2 = await agentRead(ctx(), { agentId: a, what: "messages", cursor });
    const seen = (t: string) => [...t.matchAll(/\[#(\d+) /g)].map((m) => Number(m[1]));
    const all = [...seen(p1), ...seen(p2)];
    expect(all[0]).toBe(0);
    expect(new Set(all).size).toBe(all.length);
    // 两页接得上，没有跳过。
    expect(all).toEqual(Array.from({ length: all.length }, (_, i) => i));
    // 换了参数的游标不能用。
    await expect(agentRead(ctx(), { agentId: a, what: "timeline", cursor })).rejects.toThrow(/游标无效/);
  });

  test("timeline 里读源码的命令不给输出，读文档的照常给（D-147）", async () => {
    const a = spawn("读");
    putItems(a, [
      { type: "command", command: "/bin/bash -lc 'sed -n 1,80p src/secret.ts'", exitCode: 0, outputTail: "const secret = 1;\nexport {}" },
      { type: "command", command: "cat README.md", exitCode: 0, outputTail: "# 项目说明" },
    ]);
    const t = await agentRead(ctx(), { agentId: a, what: "timeline" });
    expect(t).not.toContain("const secret");
    expect(t).toContain("读的是源码 src/secret.ts");
    expect(t).toContain("# 项目说明");
    expect(t).toContain("（已经是最后一页）");
  });

  test("doc_diff 只给文档类文件，按外部内容包起来；不能看别的 Dot 的 Agent", async () => {
    const a = spawn("改文档");
    await expect(agentRead(ctx(), { agentId: a, what: "doc_diff", path: "src/a.ts" })).rejects.toThrow(/不是文档类文件/);
    const d = await agentRead(ctx(), { agentId: a, what: "doc_diff", path: "docs/guide.md" });
    expect(d).toContain(`source=external kind=doc_diff agent=${a} path=docs/guide.md`);
    expect(d).toContain("+新的一行");
    await expect(agentRead(ctx(), { agentId: "ag_other", what: "messages" })).rejects.toThrow(/只能看自己派出的 Agent/);
  });

  test("doc_diff 按 cursor 翻页：cursor 里的偏移原样传给 docDiff，下一页的偏移原样放回 cursor（m7-spec 7.6）", async () => {
    const a = spawn("改长文档");
    const full = "😀字".repeat(10);
    const seen: number[] = [];
    const c: ReadToolContext = {
      ...ctx(),
      docDiff: async (_a, _path, offset) => {
        seen.push(offset);
        const chars = [...full];
        const end = offset + 7;
        return { text: chars.slice(offset, end).join(""), nextOffset: end < chars.length ? end : null };
      },
    };
    const bodies: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const out = await agentRead(c, { agentId: a, what: "doc_diff", path: "docs/guide.md", ...(cursor ? { cursor } : {}) });
      bodies.push(/kind=doc_diff[^\n]*>>\n([\s\S]*?)\n<<od:n0nce:end>>/.exec(out)![1]!);
      const m = /cursor="([^"]+)"/.exec(out);
      if (!m) {
        expect(out).toContain("（已经是最后一页）");
        break;
      }
      expect(out).not.toContain("offset=");
      cursor = m[1]!;
    }
    expect(seen).toEqual([0, 7, 14]);
    // 按码点切，emoji 不会被切成半个代理对；三页拼起来就是全文
    expect(bodies.join("")).toBe(full);
    // 换了路径的 cursor 不能用
    await expect(agentRead(c, { agentId: a, what: "doc_diff", path: "docs/other.md", cursor: cursor! })).rejects.toThrow(/游标无效/);
  });

  test("doc_diff 没有改动时说没有改动", async () => {
    const a = spawn("没改文档");
    const c: ReadToolContext = { ...ctx(), docDiff: async () => ({ text: "", nextOffset: null }) };
    const out = await agentRead(c, { agentId: a, what: "doc_diff", path: "docs/guide.md" });
    expect(out).toContain("（没有改动）");
    expect(out).toContain("（已经是最后一页）");
  });

  test("work_order_read、capabilities、workspace_read", async () => {
    expect(workOrderRead(ctx(), {})).toBe("没有在办的任务单。");
    const out = env.host.run("work_order.open", { dotId: env.dotId, title: "做登录页", description: "要好看", plan: [] });
    if (out.status !== "accepted") throw new Error(out.message);
    const woId = (out.result as { workOrderId: string }).workOrderId;
    expect(workOrderRead(ctx(), { workOrderId: woId })).toContain("说明：要好看");
    const c = capabilities(ctx(), {});
    expect(c).toContain("外部智能体（agent_spawn 的 agent 参数填名字）：\n- codex（默认）：Codex（版本 未知，登录状态未知）");
    expect(c).toContain(`并发名额：上限 ${env.host.store.settings().maxConcurrentAgents}`);
    expect(c).toContain("没有绑定项目。");
    expect(c).toContain("还没有读到模型列表，model 不校验");
    // 测试宿主不跑 core 的 system.status，这里直接换掉读模型里的系统状态。
    const sys = { codex: { version: "0.169.0", loggedIn: true, models: ["gpt-6-luna", "gpt-6-sol"], windowsSandbox: null, message: null }, updatedAt: "x" };
    const store = Object.create(env.host.store, { system: { value: () => sys } }) as ReadToolContext["store"];
    const c2 = capabilities({ ...ctx(), store }, {});
    expect(c2).toContain("可选模型：gpt-6-luna、gpt-6-sol");
    expect(c2).toContain("- codex（默认）：Codex（版本 0.169.0，已登录）");
    await expect(workspaceRead(ctx(), { workspaceId: "ws_nope", op: "tree" })).rejects.toThrow(/只能看你绑定的项目/);
  });

  test("capabilities 的外部智能体：能派的每个一段（版本、模型、档位、批准和约束、能力差异），不能用的只数个数（m4-spec 7.3、8.2）", () => {
    const now = new Date(env.host.clock.nowMs()).toISOString();
    const claude = builtinRuntime(CLAUDE_RUNTIME_ID, now)!;
    const caps = { ...codexCapabilities(), execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false } };
    env.host.mutate((d) => {
      d.put("agentRuntimes", {
        ...claude,
        enabled: true,
        defaultModel: "claude-sonnet-4-5",
        status: { ...claude.status, state: "ready", version: "2.1.0", models: ["claude-sonnet-4-5", "claude-opus-4-1"], capabilities: { ...caps, turns: { ...caps.turns, steering: "after_tools" } } },
      });
      d.put("agentRuntimes", {
        ...claude,
        id: "rt_acp1",
        kind: "acp",
        name: "my-agent",
        source: "local",
        enabled: true,
        accountId: "acc:rt_acp1",
        claude: null,
        modelApi: null,
        launch: { command: "/usr/bin/agent", args: [], env: {}, secretEnv: {}, levels: { read_only: { modeId: "plan", env: {}, args: [] } }, registryId: null, registryVersion: null },
        status: {
          ...claude.status,
          state: "ready",
          version: "0.3.0",
          versionMessage: "这个智能体没有在 OpenDots 里测试过",
          models: [],
          capabilities: {
            ...caps,
            turns: { ...caps.turns, steering: "none" },
            sessions: { ...caps.sessions, resumable: false },
            reports: { supportsMcp: false },
          },
        },
      });
      d.put("agentRuntimes", { ...claude, id: "rt_bad", kind: "acp", name: "broken", enabled: true, claude: null, modelApi: null, launch: { command: "x", args: [], env: {}, secretEnv: {}, levels: {}, registryId: null, registryVersion: null }, status: { ...claude.status, state: "needs_auth" } });
    });
    const c = capabilities(ctx(), {});
    expect(c).toContain("- codex（默认）：Codex（版本 未知，登录状态未知）。");
    expect(c).toContain("档位：只读、每步审批（降为只读）、工作区可写、完全访问。不联网的只读、工作区可写不用用户批准，其余要批准；只读等档位的实际约束：写的范围有系统沙箱，断网，能拒绝读取。能中途插话；能恢复会话；电脑任务：只读、仅工作目录可写、完全访问（需主机写入独占）。");
    expect(c).toContain(
      "- claude：Claude Code（版本 2.1.0，可用）。模型：默认 claude-sonnet-4-5；可选模型：claude-sonnet-4-5、claude-opus-4-1。档位：只读、每步审批、工作区可写、完全访问。派活都要用户批准（Claude Code 命令联网挡不住，也拒绝读取只拦得住一部分）",
    );
    expect(c).toContain("能中途插话（等当前工具结束）；能恢复会话；电脑任务：尚未支持。");
    expect(c).toContain("- my-agent：ACP 智能体（版本 0.3.0，可用；这个智能体没有在 OpenDots 里测试过）。");
    expect(c).toContain("档位：只读、每步审批（降为只读）、工作区可写（降为只读）、完全访问。");
    expect(c).toContain("写的范围由智能体自己实现，OpenDots 没验证，能联网，挡不住读文件");
    expect(c).toContain("不能中途插话：发给它的消息排到这一轮结束；不能恢复会话：进程退出后开新会话，平台附上原来的简报和最近一次汇报；没有 submit_report，按格式写最后一条回复，平台从里面读汇报；电脑任务：尚未支持。");
    // 默认停用的 DeepSeek Harness、轻量助手，以及要登录的 broken：不给派，只在末尾各写一行原因
    expect(c).not.toContain("- deepseek-harness：");
    expect(c).not.toContain("- broken：");
    expect(c).toContain("另有 4 个条目不可用");
    expect(c).toContain("外部智能体「deepseek-harness」已停用");
    expect(c).toContain("外部智能体「轻量助手」已停用");
    expect(c).toContain("外部智能体「broken」需要登录或配置密钥");
  });

  test("旧会话（工具集第 3 版及更早）的 capabilities 照旧只写 Codex：它的 agent_spawn 只能派 Codex", () => {
    const dot = env.host.dot(env.dotId);
    env.host.mutate((d) => {
      d.update("dotSessions", dot.currentSessionId!, { toolsetVersion: 3 });
    });
    const c = capabilities(ctx(), {});
    expect(c).toContain("外部智能体：codex（版本 未知，登录状态未知）");
    expect(c).toContain("可选模型：还没有读到 Codex 的模型列表");
    expect(c).not.toContain("agent 参数");
  });
});

describe("capabilities 里能派电脑任务的服务器（m7-spec 11.1）", () => {
  test("只列 hostMachineIds 里的机器、连没连着和名额；第 8 版之前的会话只说要接替", () => {
    const m1 = fx.machine({ id: "mch_00000000-0000-7000-8000-0000000000a1", name: "gpu1", link: { state: "ready", since: "2026-11-29T00:00:00.000Z", reason: null } });
    const m2 = fx.machine({ id: "mch_00000000-0000-7000-8000-0000000000a2", name: "gpu2" });
    env.host.mutate((d) => {
      d.put("machines", m1);
      d.put("machines", m2);
      d.update("dots", env.dotId, { allowHostAgents: true, hostMachineIds: [m1.id] });
    });
    const c = capabilities(ctx(), {});
    expect(c).toContain("可以用 target.machineId 在这些服务器上派电脑任务");
    expect(c).toContain(`服务器 gpu1（machineId ${m1.id}，连着），名额 0/1`);
    expect(c).not.toContain("gpu2");
    const dot = env.host.dot(env.dotId);
    env.host.mutate((d) => {
      d.update("dotSessions", dot.currentSessionId!, { toolsetVersion: 7 });
    });
    const old = capabilities(ctx(), {});
    expect(old).toContain("需要接替到第 8 版工具集才能指定服务器");
    expect(old).not.toContain("target.machineId");
  });
});

describe("capabilities 里没有沙箱的服务器（m7-spec 8.3，D-349，N1 块）", () => {
  test("这台服务器上的 Codex 条目只写完全访问、每次要批准；电脑任务只有完全访问；沙箱能用的照旧", () => {
    const now = new Date(env.host.clock.nowMs()).toISOString();
    const reason = "bwrap: setting up uid map: Permission denied";
    const m1 = fx.machine({ id: "mch_00000000-0000-7000-8000-0000000000b1", name: "gpu1", link: { state: "ready", since: now, reason: null }, facts: sampleFacts({ sandbox: { state: "unavailable", reason } }) });
    const m2 = fx.machine({ id: "mch_00000000-0000-7000-8000-0000000000b2", name: "gpu2", link: { state: "ready", since: now, reason: null }, facts: sampleFacts({ sandbox: { state: "ok" } }) });
    const base = builtinRuntime("rt:codex", now)!;
    const remote = (m: typeof m1) => ({
      ...base,
      id: remoteRuntimeId("codex", m.id),
      name: `Codex@${m.name}`,
      source: "machine" as const,
      enabled: true,
      accountId: `acc:codex@${m.id}`,
      machineId: m.id,
      remote: { executable: null, configDir: null, readUserSettings: null },
      status: { ...base.status, state: "ready" as const, version: "0.169.0", capabilities: codexCapabilities() },
    });
    env.host.mutate((d) => {
      d.put("machines", m1);
      d.put("machines", m2);
      d.put("agentRuntimes", remote(m1));
      d.put("agentRuntimes", remote(m2));
      d.update("dots", env.dotId, { allowHostAgents: true, hostMachineIds: [m1.id, m2.id] });
    });
    const c = capabilities(ctx(), {});
    const line = (name: string) => c.split("\n").find((l) => l.startsWith(`- ${name}：`)) ?? "";
    const gpu1 = line("Codex@gpu1");
    expect(gpu1).toContain(`档位：只有完全访问（服务器 gpu1 上 Codex 的沙箱用不了（${reason}））`);
    expect(gpu1).toContain("每次派活都要用户批准");
    expect(gpu1).toContain("能改到那台服务器上别的工作区");
    expect(gpu1).toContain("电脑任务：完全访问（需主机写入独占）");
    expect(gpu1).not.toContain("不用用户批准");
    const gpu2 = line("Codex@gpu2");
    expect(gpu2).not.toContain("只有完全访问");
    expect(gpu2).toContain("不用用户批准");
    expect(c).toContain(`服务器 gpu1（machineId ${m1.id}，连着），名额 0/1；服务器 gpu1 上 Codex 的沙箱用不了（${reason}）：这台服务器上的 Codex 只能用完全访问`);
    expect(c).toMatch(new RegExp(`服务器 gpu2（machineId ${m2.id}，连着），名额 0/1$`, "m"));
  });
});

