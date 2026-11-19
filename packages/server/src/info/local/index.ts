// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集的本地读取（m2-spec 4.3 第 3 条、4.7、第 12 节第 30 题）：local 模式的工具提供者。
// 力度（3.2"执行力度"）：根目录、路径检查、文件类型检查、照列表和照名字的拒绝读取是平台强制；
// 列表挡不挡得全、按内容扫描能不能认出所有密钥，是尽力而为——"读不到凭据"不作保证。
import { realpath } from "node:fs/promises";
import type { StateView } from "@opendots/core";
import { masterKeyConfigDir } from "../../runtime/master-key.ts";
import type { InfoToolProvider } from "../provider.ts";
import { LocalGuard, PathDenied } from "./fsguard.ts";
import { extraDenyPaths, isWithin, pathApi } from "./paths.ts";
import { InfoScopeError, localScopeProblem, ScopeFilter } from "./scope.ts";
import { DEFAULT_LOCAL_LIMITS, localTools, type LocalLimits, type LocalToolsContext } from "./tools.ts";

export { InfoScopeError, localScopeProblem, ScopeFilter } from "./scope.ts";
export { cleanText, privateKeyLines, scanSecrets, SECRET_PLACEHOLDER } from "./scan.ts";
export { deniedSegment, extraDenyPaths, isDeniedName, isWithin, pathStringProblem } from "./paths.ts";
export { DEFAULT_LOCAL_LIMITS, LIMIT_TEXT, type LocalLimits } from "./tools.ts";
export { LocalGuard, PathDenied } from "./fsguard.ts";

export interface LocalToolProviderOptions {
  /** 读模型：任务开始时重新核对 Dot 和工作区（只用 get）。 */
  store: Pick<StateView, "get">;
  /**
   * 平台的拒绝读取列表（runtime/env.ts 的 denyReadPaths，主密钥、~/.ssh、各家凭据……）。每个任务开始时取一次。
   * 数据目录由 ctx.dataDir 整个拒绝（本任务的工作区除外），不靠这份列表：它故意不含 worktrees/、tmp/、instance.json。
   */
  denyRead: () => readonly string[];
  /** 主目录（算浏览器配置、VS Code、凭据目录的位置）。 */
  home: string;
  /** 环境变量（Windows 的 APPDATA、LOCALAPPDATA，主密钥目录的 XDG_CONFIG_HOME）。默认 process.env。 */
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  /** 主密钥文件（不在默认位置时也拒绝它本身）。 */
  masterKeyFile?: string;
  /** 测试用：调小上限、正则时限。 */
  limits?: Partial<LocalLimits>;
}

/**
 * local 模式的工具：list_dir、read_file、grep。
 * 开始时重新核对范围（工作区还在、还是 ready、还属于这个 Dot、路径没变；总 Dot 的根目录还在 allowedDirs 里；根目录还在），
 * 不满足就抛 InfoScopeError，运行器按失败处理、把原因写进 failure。不是 local 模式的任务返回空工具集（本地和联网二选一，4.3 第 5 条）。
 */
export function createLocalToolProvider(opts: LocalToolProviderOptions): InfoToolProvider {
  return async (ctx) => {
    if (ctx.task.mode !== "local") return { tools: [], close: async () => {} };
    const platform = opts.platform ?? process.platform;
    const env = opts.env ?? process.env;
    const problem = localScopeProblem(ctx.task, opts.store, ctx.settings, platform);
    if (problem) throw new InfoScopeError(problem);
    const denyPaths = [
      ...opts.denyRead(),
      ...extraDenyPaths({ home: opts.home, env, platform }),
      masterKeyConfigDir({ home: opts.home, env, platform }),
      ...(opts.masterKeyFile ? [opts.masterKeyFile, `${opts.masterKeyFile}.next`] : []),
    ];
    let guard: LocalGuard;
    try {
      guard = await LocalGuard.create({
        roots: ctx.task.scope.roots,
        dataDir: ctx.dataDir,
        denyPaths,
        platform,
        scope: new ScopeFilter(ctx.task.scope.paths, ctx.task.scope.roots, platform),
        workspaceRoots: ctx.task.scope.workspaceIds.length > 0,
      });
    } catch (e) {
      if (e instanceof PathDenied) throw new InfoScopeError(e.message);
      throw e;
    }
    // 总 Dot：上面 localScopeProblem 只在字符串上核对了"根目录在 allowedDirs 里"。根目录本身如果是个符号链接
    // （比如 allowedDirs 里的某个子目录被 Agent 换成了指向主目录的链接），realpath 之后就跑到外面去了，这里按真实路径再核对一次。
    if (ctx.task.scope.workspaceIds.length === 0) {
      const api = pathApi(platform);
      const allowed = await Promise.all(
        ctx.settings.info.allowedDirs.filter((d) => api.isAbsolute(d)).map((d) => realpath(api.resolve(d)).catch(() => null)),
      );
      for (const r of guard.roots) {
        if (!allowed.some((a) => a !== null && isWithin(a, r.real, platform))) {
          throw new InfoScopeError(`根目录 ${r.path} 实际指向 ${r.real}，不在允许总 Dot 读取的目录里`);
        }
      }
    }
    // 根目录本身就在拒绝读取的位置（总 Dot 的 allowedDirs 指到了 ~/.ssh 之类）：照样拒绝，按失败处理
    for (let i = 0; i < guard.roots.length; i++) {
      const why = guard.denyReason(i, guard.roots[i]!.real);
      if (why) throw new InfoScopeError(`根目录 ${guard.roots[i]!.path} 不能读：${why}`);
    }
    const tc: LocalToolsContext = { guard, ctx, limits: { ...DEFAULT_LOCAL_LIMITS, ...opts.limits }, runners: new Set() };
    return {
      tools: localTools(tc),
      close: async () => {
        await Promise.all([...tc.runners].map((r) => r.close()));
        tc.runners.clear();
      },
    };
  };
}
