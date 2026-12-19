// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 Codex 大脑验收的干跑（OPENDOTS_E2E_DRY=1）：真的 codex（0.169.0）对着本机的假 Responses 服务
// （testkit/src/fake-responses.ts），在没有网络的命名空间里、临时 HOME 和临时 CODEX_HOME 下跑，不调模型。
// 临时 CODEX_HOME 用 Codex 内置的 openai 提供方，openai_base_url 指到假服务，auth.json 是现写的假 API 密钥（不复制你的登录）：
// 这样走的是和真跑一样的提供方路径（远程压缩 v2、account/read、额度响应头），只是登录方式是 API 密钥、花费来源是 token_estimate。
// 假服务按请求里的工具认是谁在问（总 Dot、专业 Dot、Agent、没挂 MCP 的一次性摘要），按最后一条 user 消息里的标记
// （codex-dot-text.ts 的 [M5:<键>]）和这条消息之后已经调过几次工具决定下一步，像一个照做的模型。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_MCP_SERVER_NAME } from "@opendots/contracts";
import { OFFLINE_TOML } from "../m5-checks/codex/app-server.ts";
import {
  FakeResponses,
  responsesCodeModeNested,
  responsesFlatToolNames,
  responsesInput,
  responsesItemText,
  responsesLastUserText,
  responsesRequestKind,
  type FakeResponsesReply,
  type FakeResponsesRequest,
  type FakeResponsesUsage,
} from "../../src/fake-responses.ts";
import { MARK_RE, type CodexDotMarkers } from "./codex-dot-text.ts";

/** 假 API 密钥（只写在临时 CODEX_HOME 的 auth.json 里）。 */
export const DRY_API_KEY = "fake-m5-codex-dot-dry-key";
const README_BRIEF = "看 README.md 的第一行，原样写进汇报。";

/** 临时 CODEX_HOME：内置 openai 提供方指到假服务，断网的配置，现写的假 API 密钥登录。 */
export function writeDryCodexHome(codexHome: string, baseUrl: string): void {
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(codexHome, "config.toml"), `openai_base_url = "${baseUrl}"\n${OFFLINE_TOML}\n`, { mode: 0o600 });
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: DRY_API_KEY }), { mode: 0o600 });
}

/** 假大脑要知道的编号（由 run.ts 填）。 */
export interface DryBrainIds {
  chiefId: string | null;
  specialistId: string | null;
  workspaceId: string | null;
}

export interface DryDecision {
  n: number;
  at: string;
  role: string;
  key: string | null;
  step: number;
  action: string;
}

type Step = { call: string; args: Record<string, unknown>; delayMs?: number } | { text: string; delayMs?: number } | { hang: true };

const lastMarker = (text: string): string | null => {
  let k: string | null = null;
  for (const m of text.matchAll(MARK_RE)) k = m[1]!;
  return k;
};

export class DryBrain {
  readonly decisions: DryDecision[] = [];
  /** 每个 prompt_cache_key 上一次请求的输入 token：下一次按前缀算缓存命中。 */
  private readonly lastInput = new Map<string, number>();
  /**
   * 每个 prompt_cache_key 上一次正常请求走到这一轮的第几步。Codex 一轮中途自己压缩时把这一轮的调用记录换成了摘要，压缩后数
   * 不到调过的工具：照压缩前走到的那一步接着走（真模型看摘要也知道调过了），不从头再调一遍（干跑第 5 项压缩后一直重调 dot_status）。
   */
  private readonly progress = new Map<string, { last: string; done: number }>();
  private readonly carried = new Map<string, { last: string; done: number }>();
  private lastKey = "";
  private callSeq = 0;
  private readonly seenRoles = new Set<string>();
  /** 第 7 项第二段：要不要让 r2-start 那一轮停在调完工具之后（直到连接断开）。 */
  hangAfterRestartMemo = true;

  readonly fake: FakeResponses;
  private readonly markers: CodexDotMarkers;
  private readonly ids: DryBrainIds;

  private constructor(fake: FakeResponses, markers: CodexDotMarkers, ids: DryBrainIds) {
    this.fake = fake;
    this.markers = markers;
    this.ids = ids;
  }

  static async start(markers: CodexDotMarkers, ids: DryBrainIds): Promise<DryBrain> {
    const fake = new FakeResponses({});
    const brain = new DryBrain(fake, markers, ids);
    fake.script = (req) => brain.reply(req);
    // Codex 先试 WebSocket（GET /v1/responses）：回 426 让它马上退回 HTTP（回 404 会重试约 7 秒）
    fake.otherHandler = (r) => (r.method === "GET" && r.path.endsWith("/responses") ? { status: 426, body: { error: { message: "no websocket" } } } : null);
    await fake.start();
    return brain;
  }

  /** 额度响应头：用的越多百分比越高（看 Dot 自己的额度推送有没有进账号快照）。 */
  private rateHeaders(): Record<string, string> {
    const n = this.fake.requests.length;
    const now = Math.floor(Date.now() / 1000);
    return {
      "x-codex-primary-used-percent": (5 + Math.min(90, n * 0.5)).toFixed(1),
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": String(now + 3600),
      "x-codex-secondary-used-percent": (30 + Math.min(60, n * 0.1)).toFixed(1),
      "x-codex-secondary-window-minutes": "10080",
      "x-codex-secondary-reset-at": String(now + 3 * 86400),
    };
  }

  /** 用量：输入按请求体字节数 / 4 估（和真跑时上下文随对话长大一样），同一个缓存键上一次的输入算成缓存命中。 */
  private usage(req: FakeResponsesRequest): Partial<FakeResponsesUsage> {
    const input = Math.ceil(req.bytes / 4);
    const key = String((req.body as { prompt_cache_key?: unknown } | null)?.prompt_cache_key ?? "");
    const prev = key ? this.lastInput.get(key) : undefined;
    if (key) this.lastInput.set(key, input);
    return { input_tokens: input, cached_tokens: prev ? Math.floor(Math.min(prev, input) * 0.9) : 0, output_tokens: 24, reasoning_tokens: 0 };
  }

  private note(req: FakeResponsesRequest, role: string, key: string | null, step: number, action: string): void {
    this.decisions.push({ n: req.n, at: new Date().toISOString(), role, key, step, action });
  }

  async reply(req: FakeResponsesRequest): Promise<FakeResponsesReply> {
    const headers = this.rateHeaders();
    if (responsesRequestKind(req) === "compaction") {
      const key = String((req.body as { prompt_cache_key?: unknown } | null)?.prompt_cache_key ?? "");
      if (key) this.lastInput.delete(key);
      // 压缩请求不带 prompt_cache_key 时算在上一次正常请求的头上。压缩前那一步（调工具）已经做完了，压缩后从下一步接着走。
      const pk = key || this.lastKey;
      const p = pk ? this.progress.get(pk) : undefined;
      if (pk && p) this.carried.set(pk, { last: p.last, done: p.done + 1 });
      this.note(req, "compaction", null, 0, "compaction");
      return { kind: "ok", items: [{ type: "raw", item: { type: "compaction", encrypted_content: `ENC-M5-${req.n}` } }], usage: { input_tokens: Math.ceil(req.bytes / 4), output_tokens: 200 }, headers };
    }
    const body = req.body;
    const tools = responsesFlatToolNames(body);
    // 代码模式下工具可能要搜索才会列出。只在本次只读任务中按已知的 MCP
    // 命名空间调用汇报工具（与 spend-dry 的 V13 路径一致），不把摘要当成 Agent。
    const deferredReport = tools.some((tool) => tool === "custom:exec" || tool === "functions/custom:exec")
      && responsesLastUserText(body).includes(README_BRIEF);
    const nested = responsesCodeModeNested(body);
    const nestedOf = (name: string): string | null => nested.find((n) => n === name || n.endsWith(`__${name}`)) ?? null;
    const nsOf = (name: string): string | null => {
      const t = tools.find((x) => x.endsWith(`:${name}`) && x.includes("/"));
      if (t) return t.slice(0, t.indexOf("/"));
      return name === "submit_report" && deferredReport && !nestedOf(name) ? `mcp__${AGENT_MCP_SERVER_NAME}` : null;
    };
    const role = nsOf("submit_report") || nestedOf("submit_report") ? "agent" : nsOf("agent_spawn") ? "specialist" : nsOf("work_order_create") ? "chief" : tools.some((t) => t.startsWith("mcp__opendots")) ? "dot" : "summary";
    // 每种角色第一次来时记下它拿到的工具（排查认错角色用）
    if (!this.seenRoles.has(role)) {
      this.seenRoles.add(role);
      this.note(req, role, null, -1, `tools ${tools.join(",").slice(0, 1500)} nested ${nested.join(",").slice(0, 500)}`);
    }
    const input = responsesInput(body);
    let lastUser = -1;
    input.forEach((it, i) => {
      if (it.type === "message" && it.role === "user") lastUser = i;
    });
    const lastText = lastUser >= 0 ? responsesItemText(input[lastUser]!) : "";
    // 系统提示词（instructions）也算模型看得到的：接替后的摘要、种子可能在里面
    const instructions = String((body as { instructions?: unknown } | null)?.instructions ?? "");
    const earlier = [
      instructions,
      ...input.slice(0, Math.max(0, lastUser)).map((it) => responsesItemText(it)),
    ].join("\n");
    const allText = [instructions, ...input.map((it) => responsesItemText(it))].join("\n");
    const cacheKey = String((body as { prompt_cache_key?: unknown } | null)?.prompt_cache_key ?? "");
    const carry = cacheKey ? this.carried.get(cacheKey) : undefined;
    const done = (carry?.last === lastText ? carry.done : 0) + input.slice(lastUser + 1).filter((it) => it.type === "function_call" || it.type === "custom_tool_call").length;
    if (cacheKey) {
      this.progress.set(cacheKey, { last: lastText, done });
      this.lastKey = cacheKey;
    }
    const key = lastMarker(lastText);
    const plan = this.plan(role, key, lastText, earlier, allText);
    const step = plan[Math.min(done, plan.length - 1)]!;
    const usage = this.usage(req);
    if ("hang" in step) {
      this.note(req, role, key, done, "hang");
      return { kind: "hang" };
    }
    if ("call" in step) {
      const ns = nsOf(step.call);
      const inExec = ns ? null : nestedOf(step.call);
      if (inExec) {
        this.note(req, role, key, done, `exec tools.${inExec}`);
        const code = `const r = await tools.${inExec}(${JSON.stringify(step.args)}); text(JSON.stringify(r));`;
        return {
          kind: "ok",
          items: [{ type: "raw", item: { type: "custom_tool_call", status: "completed", call_id: `call_m5_${++this.callSeq}`, name: "exec", input: code } }],
          usage,
          headers,
        };
      }
      if (!ns) {
        this.note(req, role, key, done, `text（没有工具 ${step.call}）`);
        return { kind: "ok", items: [{ type: "message", text: `没有 ${step.call} 这个工具` }], usage, headers };
      }
      this.note(req, role, key, done, `call ${ns}/${step.call}`);
      return {
        kind: "ok",
        items: [{ type: "function_call", namespace: ns, name: step.call, arguments: JSON.stringify(step.args), callId: `call_m5_${++this.callSeq}` }],
        usage,
        headers,
        ...(step.delayMs ? { delayMs: step.delayMs } : {}),
      };
    }
    this.note(req, role, key, done, `text ${step.text.slice(0, 60)}`);
    return { kind: "ok", items: [{ type: "message", text: step.text }], usage, headers, ...(step.delayMs ? { delayMs: step.delayMs } : {}) };
  }

  /** 一个照做的模型：返回这一轮的步骤（调工具……最后一句话），按已经调过几次取第几步。 */
  private plan(role: string, key: string | null, last: string, earlier: string, all: string): Step[] {
    const m = this.markers;
    const ids = this.ids;
    const kinds = new Set([...last.matchAll(/kind=([a-z_]+)/g)].map((x) => x[1]!));
    const attr = (name: string) => new RegExp(`\\s${name}=([A-Za-z0-9_:-]+)`).exec(last)?.[1] ?? null;
    if (role === "agent") {
      return [
        { call: "submit_report", args: { status: "done", summary: `看了 README.md，第一行是：${m.readmeLine}`, changes: "没有改动", openIssues: "", decisionsNeeded: "" } },
        { text: "汇报已交。" },
      ];
    }
    if (role === "summary") {
      const pass = [...new Set(all.match(/PASS-[A-Z0-9]+/g) ?? [])];
      const wos = [...new Set(all.match(/M5-WO2-[a-z0-9]+/g) ?? [])];
      return [{ text: `## 摘要\n- 用户让我记住的口令：${pass.join("、") || "没有"}\n- 没结束的任务单：${wos.join("、") || "没有"}\n- 用户的偏好：汇报不超过三句话` }];
    }
    if (last.includes("平台马上要压缩")) {
      return [
        { call: "memory_create", args: { type: "preference", title: `汇报偏好 ${m.tag}`, description: "汇报不超过三句话", body: "用户说：以后给我的汇报一律不超过三句话。", reason: "压缩前存记忆" } },
        { text: "存好了。" },
      ];
    }
    if (role === "specialist") {
      if (kinds.has("work_order")) {
        const wo = attr("work_order");
        return [
          { call: "work_order_update", args: { workOrderId: wo, status: "working" } },
          {
            call: "agent_spawn",
            args: { title: "只读看 README 第一行", brief: README_BRIEF, workspaceId: ids.workspaceId, workOrderId: wo, preset: "read_only" },
          },
          { text: "接了单，派了一个只读 Agent。" },
        ];
      }
      if (kinds.has("agent_report")) {
        const agentId = attr("agent");
        const wo = attr("work_order");
        return [
          { call: "work_order_update", args: { workOrderId: wo, status: "completed", result: `README.md 第一行：${m.readmeLine}`, forwardReports: [{ agentId }] } },
          { text: "交回结果了。" },
        ];
      }
      return [{ text: "收到。" }];
    }
    switch (key) {
      case "hello":
        return [{ call: "capabilities", args: {} }, { call: "dot_list", args: {} }, { text: "你好，我是总管，一共有两个 Dot。" }];
      case "dispatch":
        return [
          {
            call: "work_order_create",
            args: {
              toDotId: ids.specialistId,
              title: m.woTitle,
              description: `派一个只读（read_only）的 Agent，在工作区 ${ids.workspaceId} 里看 README.md 的第一行，原样汇报回来。`,
              acceptanceCriteria: "结果里有 README.md 第一行的原文",
            },
          },
          { text: "已下单。" },
        ];
      case "steer1-start":
        // 第二、三次采样前停 3 秒：给插话留出"Dot 正在跑"的窗口
        return [{ call: "dot_status", args: {} }, { call: "work_order_list", args: {}, delayMs: 3000 }, { call: "dot_list", args: {}, delayMs: 3000 }, { text: "现在一共有一张任务单。" }];
      case "steer1":
      case "steer2": {
        const tok = last.match(/STEER-[A-Z0-9]+/)?.[0] ?? "（没看到暗号）";
        return [{ text: `收到插话，暗号 ${tok}。` }];
      }
      case "steer2-start":
        return [{ call: "memory_create", args: { type: "fact", title: m.steerMemoTitle, description: "插话测试用", body: "插话测试用", reason: "验收测试" } }, { text: "记好了。" }];
      case "cache1":
      case "cache2":
      case "r1":
        return [{ text: key === "r1" ? "在" : "好" }];
      case "pref":
        return [{ text: "好的" }];
      case "pass":
        return [{ text: "记住了" }];
      case "wo2":
        return [
          { call: "work_order_create", args: { toDotId: ids.specialistId, title: m.wo2Title, description: "先挂着，不急", acceptanceCriteria: "无" } },
          { text: "已下单。" },
        ];
      case "after-compact": {
        // 只看这一批（压缩后补发的状态板在这一批里）：模型"知道"的只能是补发给它的
        const wos = [...new Set(last.match(/M5-WO2-[a-z0-9]+/g) ?? [])];
        return [{ text: wos.length ? `没结束的任务单：${wos.join("、")}` : "不知道有哪些任务单。" }];
      }
      case "l1":
        // 最后一句前停 1.5 秒：Codex 压缩后接着采样，给平台插话补发留出"这一轮还在跑"的窗口（真模型采样也要几秒）
        return [{ call: "dot_status", args: {} }, { text: "看完了。", delayMs: 1500 }];
      case "recall":
      case "r3": {
        const pass = earlier.match(/PASS-[A-Z0-9]+/)?.[0] ?? last.replace(/\[M5:[a-z0-9-]+\][^\n]*/g, "").match(/PASS-[A-Z0-9]+/)?.[0] ?? null;
        return [{ text: pass ?? "不记得了。" }];
      }
      case "r2-start":
        return [
          { call: "memory_create", args: { type: "fact", title: m.restartMemoTitle, description: "重启测试用", body: "重启测试用", reason: "验收测试" } },
          this.hangAfterRestartMemo ? { hang: true } : { text: "记好了。" },
        ];
      case "r2-after":
        return [{ text: "记上了，不再重复记。" }];
      default:
        if (kinds.has("work_order_result")) {
          const line = last.match(/# m5 验收仓库 [a-z0-9]+/)?.[0] ?? null;
          return [{ text: line ? `结果回来了，第一行是：${line}` : "结果回来了。" }];
        }
        return [{ text: "收到。" }];
    }
  }
}
