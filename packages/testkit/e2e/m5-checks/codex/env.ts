// SPDX-License-Identifier: GPL-3.0-or-later
// 每项核对的公共环境：假 Responses 服务、假的 opendots_dot MCP 服务、临时 CODEX_HOME、一个 app-server。
// 全部只在 /tmp/m5chk-* 下，只听 127.0.0.1。调用方必须在没有外网的网络命名空间里（AppServer.start 会先查）。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeMcpServer, type FakeMcpTool } from "../../../src/fake-mcp.ts";
import { AppServer, makeCodexHome, type CodexHome } from "./app-server.ts";
import { FakeResponses, inputOf, itemText, lastUserText, text, type Reply, type Script } from "./fake-responses.ts";

export function checksRoot(): string {
  const r = process.env.OPENDOTS_M5CHK_ROOT ?? `/tmp/m5chk-codex-${process.pid}`;
  if (!r.startsWith("/tmp/m5chk-")) throw new Error(`OPENDOTS_M5CHK_ROOT 必须在 /tmp/m5chk-* 下：${r}`);
  mkdirSync(r, { recursive: true, mode: 0o700 });
  return r;
}

export interface CheckEnv {
  root: string;
  fake: FakeResponses;
  mcp: FakeMcpServer;
  h: CodexHome;
  s: AppServer;
  /** 再起一个 app-server（同一个 CODEX_HOME），用完自己 stop。 */
  restart(opts?: { args?: string[]; env?: Record<string, string>; experimentalApi?: boolean }): Promise<AppServer>;
  close(): Promise<void>;
}

export interface EnvOptions {
  script?: Script;
  mcpTools?: FakeMcpTool[];
  mcpToken?: string | null;
  model?: string;
  topToml?: string;
  extraToml?: string;
  args?: string[];
  env?: Record<string, string>;
}

export const DOT_CREDENTIAL = "odc_m5chk_SECRET_7f3a9b";

export async function openEnv(name: string, opts: EnvOptions = {}): Promise<CheckEnv> {
  const root = join(checksRoot(), name);
  const fake = await FakeResponses.start(opts.script ?? directedScript());
  const mcp = await FakeMcpServer.start({
    token: opts.mcpToken === undefined ? DOT_CREDENTIAL : opts.mcpToken,
    tools: opts.mcpTools ?? [
      { name: "echo", description: "Echo back msg.", inputSchema: { type: "object", properties: { msg: { type: "string" } } }, reply: (a) => `echo:${String(a.msg ?? "")}` },
    ],
  });
  const h = makeCodexHome(root, {
    baseUrl: fake.baseUrl,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.topToml ? { topToml: opts.topToml } : {}),
    ...(opts.extraToml ? { extraToml: opts.extraToml } : {}),
  });
  const servers: AppServer[] = [];
  const s = await AppServer.start(h, { ...(opts.args ? { args: opts.args } : {}), ...(opts.env ? { env: opts.env } : {}) });
  servers.push(s);
  return {
    root,
    fake,
    mcp,
    h,
    s,
    async restart(o: { args?: string[]; env?: Record<string, string>; experimentalApi?: boolean } = {}) {
      const s2 = await AppServer.start(h, o);
      servers.push(s2);
      return s2;
    },
    async close() {
      for (const x of servers) await x.stop().catch(() => {});
      await mcp.stop().catch(() => {});
      await fake.stop().catch(() => {});
    },
  };
}

/**
 * 按用户消息里的指令回：`[[CALL <命名空间>/<工具> <JSON 参数>]]` 回一个带 namespace 的函数调用，`[[CMD <命令>]]` 回 exec_command，
 * `[[FN <名字> <JSON 参数>]]` 回一个不带 namespace 的函数调用。工具结果回来之后（最后一项是 *_output）回 "done: <结果>"。
 * 没有指令回 "ok"。
 */
export function directedScript(onOther?: Script): Script {
  return (req, srv) => {
    const inp = inputOf(req.body);
    const last = inp[inp.length - 1];
    if (last && String(last.type).endsWith("_output")) return text(`done: ${itemText(last).slice(0, 2000)}`);
    const t = lastUserText(req.body);
    let m = /\[\[CALL ([^/\s]+)\/(\S+) (\{.*?\})\]\]/s.exec(t);
    if (m) return { kind: "ok", items: [{ type: "function_call", namespace: m[1]!, name: m[2]!, arguments: m[3]! }] } satisfies Reply;
    m = /\[\[FN (\S+) (\{.*?\})\]\]/s.exec(t);
    if (m) return { kind: "ok", items: [{ type: "function_call", name: m[1]!, arguments: m[2]! }] } satisfies Reply;
    m = /\[\[CMD (.*?)\]\]/s.exec(t);
    if (m) return { kind: "ok", items: [{ type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: m[1]!, yield_time_ms: 10_000 }) }] } satisfies Reply;
    return onOther ? onOther(req, srv) : text("ok");
  };
}
