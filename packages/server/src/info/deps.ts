// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集运行器的依赖（m2-spec 4.1）。由 app.ts 组装，经 EffectRegistryDeps.info 带进 info.run 的处理函数。
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRef, SearchSourceConfig } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import type { Timers } from "../dot/deps.ts";
import type { Clock, CommandSink } from "../types.ts";
import type { HttpRequestOptions } from "./net/http.ts";
import type { ProxyEnv } from "./net/proxy.ts";
import type { InfoToolProvider } from "./provider.ts";
import type { SearchSource } from "./search/index.ts";
import type { LookupFn, SsrfPolicy } from "./ssrf.ts";

export interface InfoLogger {
  warn(message: string, data?: Record<string, unknown>): void;
}

export interface InfoEffectDeps {
  store: Pick<StateView, "get" | "settings">;
  sink: CommandSink;
  clock: Clock;
  /** 平台的数据目录：任务文件写在 `<数据目录>/info/<id>/`。 */
  dataDir: string;
  randomBytes: (n: number) => Uint8Array;
  /** 信息搜集模型 → pi-ai 的模型和密钥（默认 resolveDotModel）。 */
  resolveModel: (ref: ModelRef) => Promise<{ model: Model<any>; apiKey?: string }>;
  /** 发请求的函数；默认 pi-ai compat 的 streamSimple。测试传假模型。 */
  streamSimple?: StreamFn;
  /** 已知密钥值换成占位符（vault.redactText）。 */
  redact: (text: string) => string;
  /** 按名字取密钥（搜索来源的密钥）。 */
  revealSecret: (name: string) => string | null;
  /** 读代理设置用的环境变量（平台自己的 hostEnv）。 */
  env: ProxyEnv;
  /** 抓取的 SSRF 策略：放行回环只给测试（allowLoopbackForTests 由 createOpenDots 的选项传入）、OpenDots 自己的端口。 */
  ssrf: SsrfPolicy;
  /** 主机名解析（默认系统解析器）；测试注入。 */
  lookup?: LookupFn;
  /** 只给测试：抓取和搜索来源信任的自签证书。 */
  tlsCa?: HttpRequestOptions["ca"];
  /** 测试替换搜索来源：返回非 null 就用它。 */
  searchSource?: (cfg: SearchSourceConfig) => SearchSource | null;
  /** 远程 MCP 工具（D-local 的 mcp/ 提供）；没接上时 web 任务照常跑、没有 MCP 工具。 */
  mcpTools?: InfoToolProvider;
  /** 本地读取（D-local 的 local/ 提供）；没接上时 local 任务直接失败"本地读取还没接上"。 */
  localTools?: InfoToolProvider;
  timers?: Timers;
  /** 供应商临时错误的退避间隔，默认 2、8、30 秒（m1-spec 3.7）。 */
  retryDelaysMs?: number[];
  /** HTML 转换的时限，默认 10 秒。 */
  htmlTimeoutMs?: number;
  /** HTML 转换的 worker 入口（m6-spec 4.3）。默认问 layout：开发时是 info/worker.ts，打包后是 app/info-worker.mjs。 */
  infoWorker?: string;
  /** 结束时等工具关闭（MCP 连接等）、等最后几次提交的最长时间，默认 5 秒。 */
  closeGraceMs?: number;
  logger?: InfoLogger;
}
