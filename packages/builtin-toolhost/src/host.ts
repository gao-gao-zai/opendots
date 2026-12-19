// SPDX-License-Identifier: GPL-3.0-or-later
import { parseToolHostConfig } from "./config.ts";
import { createCommandRunner } from "./commands.ts";
import { createFileTools } from "./files.ts";
import { isRecord, parseToolCall, requiresApproval, ToolError, TOOLHOST_PROTOCOL_VERSION } from "./protocol.ts";

type Id = string | number;
type Write = (message: Record<string, unknown>) => void;
const validId = (value: unknown): value is Id => typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
const keyOf = (id: Id): string => `${typeof id}:${id}`;

/** 一条私有连接对应一个 Agent 的一代会话。重启后没有活跃批准。 */
export class ToolHost {
  #state: "new" | "initializing" | "ready" | "closing" | "closed" = "new";
  #files: ReturnType<typeof createFileTools> | null = null;
  #commands: ReturnType<typeof createCommandRunner> | null = null;
  #config: Awaited<ReturnType<typeof parseToolHostConfig>> | null = null;
  #active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  #closing: Promise<void> | null = null;
  #fatal: ToolError | null = null;
  readonly write: Write;
  constructor(write: Write) { this.write = write; }

  error(id: Id | null, code: number, message: string, detail?: string): void {
    this.write({ jsonrpc: "2.0", id, error: { code, message, ...(detail ? { data: { code: detail } } : {}) } });
  }
  async handle(value: unknown): Promise<void> {
    if (!isRecord(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string" || (value.id !== undefined && !validId(value.id))) { this.error(null, -32600, "无效 JSON-RPC 请求"); return; }
    const id = value.id;
    const reply = (result: unknown): void => { if (validId(id)) this.write({ jsonrpc: "2.0", id, result }); };
    try {
      if (value.method === "initialize") {
        if (!validId(id)) throw new ToolError("invalid_request", "initialize 必须带请求编号");
        if (this.#state !== "new") throw new ToolError("already_initialized", "工具宿主不能重复初始化");
        this.#state = "initializing";
        try {
          const config = await parseToolHostConfig(value.params);
          if (this.#state !== "initializing") throw new ToolError("closed", "工具宿主已关闭");
          this.#config = config;
          this.#files = createFileTools(config);
          this.#commands = createCommandRunner(config);
          this.#state = "ready";
          reply({ protocolVersion: TOOLHOST_PROTOCOL_VERSION });
        } catch (error) { if (this.#state === "initializing") this.#state = "new"; throw error; }
      } else if (value.method === "tool.cancel") {
        if (!isRecord(value.params) || !validId(value.params.requestId)) throw new ToolError("invalid_params", "tool.cancel 需要 requestId");
        const active = this.#active.get(keyOf(value.params.requestId));
        active?.controller.abort();
        reply({ cancelled: !!active });
      } else if (value.method === "shutdown") {
        await this.close();
        reply({ closed: true });
      } else if (value.method === "tool.call" || value.method === "tool.check") {
        if (!validId(id)) throw new ToolError("invalid_request", "tool.call 必须带请求编号");
        if (this.#state !== "ready" || !this.#config || !this.#files || !this.#commands) throw new ToolError("not_ready", "工具宿主尚未初始化或已关闭");
        if (this.#active.size !== 0) throw new ToolError("busy", "前一项工具调用尚未结束");
        const call = parseToolCall(value.params);
        const checking = value.method === "tool.check";
        if (checking && call.name === "run") throw new ToolError("invalid_params", "tool.check 仅用于文件工具预检");
        if (!checking && requiresApproval(this.#config, call.name) && call.approved !== true) throw new ToolError("approval_required", "本次工具调用需要用户批准");
        const controller = new AbortController();
        const files = this.#files;
        const commands = this.#commands;
        const done = Promise.resolve().then(async () => {
          if (checking) {
            if (call.name === "run") throw new ToolError("invalid_params", "不支持命令预检");
            await files.check(call.name, call.arguments, controller.signal);
            reply({ allowed: true });
            return;
          }
          const result = call.name === "run" ? await commands.run(call.arguments, controller.signal) : await files.call(call.name, call.arguments, controller.signal);
          reply(result);
        }).catch((error: unknown) => this.#fail(id, error)).finally(() => { this.#active.delete(keyOf(id)); });
        this.#active.set(keyOf(id), { controller, done });
        await done;
      } else if (validId(id)) this.error(id, -32601, "未知方法");
    } catch (error) { if (validId(id)) this.#fail(id, error); }
  }
  #fail(id: Id, error: unknown): void {
    if (error instanceof ToolError && error.code === "cleanup_failed") {
      // 尚未确认进程树退出时，本代宿主不能接下一项工作或宣告关闭成功。
      this.#fatal = error;
      this.#state = "closing";
      for (const active of this.#active.values()) active.controller.abort();
    }
    if (error instanceof ToolError) this.error(id, error.code === "invalid_params" ? -32602 : -32000, error.message, error.code);
    else this.error(id, -32000, error instanceof Error ? error.message : "工具执行失败", "tool_failed");
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#state = "closing";
    const active = [...this.#active.values()];
    for (const entry of active) entry.controller.abort();
    this.#closing = (async () => {
      await Promise.allSettled(active.map((entry) => entry.done));
      await this.#commands?.close();
      if (this.#fatal) throw this.#fatal;
      this.#state = "closed";
    })();
    return this.#closing;
  }
}
