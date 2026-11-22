// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 各块接进 app.ts 的工厂函数用的公共类型（m5-spec 第 14 节）。
// 第一波 A～D 并行时 app.ts 只有 S 改过：每块的接线写在自己模块导出的工厂函数里，S 在 app.ts 里先调好占位
// （A：dot/external.ts、dot/codex-brain.ts；B：runtimes/claude-dot.ts；C：proxy/spend.ts；D：http/api-tokens.ts）。
// E 改启动顺序时只动 app.ts 里调用它们的地方。
import type { DotBrainDriver, ExternalBrainKind, Settings } from "@opendots/contracts";
import type { CommandBus } from "./bus/command-bus.ts";
import type { Db } from "./db/database.ts";
import type { PlatformProcessManager } from "./process/index.ts";
import type { ModelApiProxy } from "./proxy/server.ts";
import type { ProxyTokens } from "./proxy/tokens.ts";
import type { Logger, MemoryOutputFeed } from "./runtime/basics.ts";
import type { RuntimeDriverRegistry } from "./runtimes/registry.ts";
import type { FileSecretVault } from "./secrets/vault.ts";
import type { SqliteStore } from "./store/sqlite-store.ts";
import type { Clock, IdGen, Paths } from "./types.ts";
import type { DotOutputFeed } from "./dot/output.ts";

/** app.ts 交给各块工厂函数的东西：照 M1～M4 的组装，各块按需取用，不够的由 E 在第二波补。 */
export interface BlockDeps {
  paths: Paths;
  db: Db;
  store: SqliteStore;
  /** 提交命令、订阅事件（CommandSink + EventFeed）。 */
  bus: CommandBus;
  clock: Clock;
  ids: IdGen;
  logger: Logger;
  processes: PlatformProcessManager;
  vault: FileSecretVault;
  /** 外部智能体的适配器（按条目），外部大脑的 Dot 也按条目取。 */
  drivers: RuntimeDriverRegistry;
  proxyTokens: ProxyTokens;
  modelProxy: ModelApiProxy;
  output: MemoryOutputFeed;
  dotOutput?: DotOutputFeed;
  settings: () => Settings;
  hostEnv: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  /** Agent 的拒绝读取清单（runtime/env.ts 的 denyReadPaths）。 */
  denyRead: () => string[];
  /** 日志、文件写盘前的脱敏（密钥库的值、代理令牌、平台令牌）。 */
  redactText: (text: string) => string;
  randomBytes: (n: number) => Uint8Array;
}

/** 一块在后台跑的东西：start() 在 app.start() 里调，stop() 在 app.stop() 里调（崩溃模拟时 crash 为 true，不提交任何结果）。 */
export interface BlockService {
  start(): Promise<void>;
  stop(opts?: { crash?: boolean }): Promise<void>;
}

/** 外部大脑的驱动，按种类（m5-spec 2.4）：Codex 归 A 块，Claude 归 B 块。没有实现时为 null。 */
export type DotBrainDrivers = Readonly<Record<ExternalBrainKind, DotBrainDriver | null>>;

/** 占位：什么也不做的后台服务。 */
export function idleService(): BlockService {
  return {
    async start() {},
    async stop() {},
  };
}
