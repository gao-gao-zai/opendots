// SPDX-License-Identifier: GPL-3.0-or-later
// 把 H2 的进程管理接进 H1 的运行框架（prepare / handlers / shutdown 三个钩子）。main.ts 和测试都用这里。
// L1 的 project.clone（clone.ts）用进程管理起 git、记运行记录，断线时由进程管理的收尾一起杀、删。
// 转发端口（R1）以后接在这里：prepare 里开、shutdown 里先关（4.3 第 1 步），再交给进程管理收尾。
// 平台 git（git.run）和文件操作（fs.*）由 G1 接进来：git.run 用进程管理的后端的平台容器。
// Dot 读服务器上的文件（ws.read、ws.docDiff、ws.probeProject）由 D1 接进来，复用 S/workspace/read.ts。
import { CloneService, type CloneServiceOptions } from "./clone.ts";
import { Helper, type HelperOptions } from "./helper.ts";
import { FsOps } from "./platform/fs.ts";
import { GitRunner } from "./platform/git.ts";
import { SandboxProbe } from "./platform/sandbox.ts";
import { WsOps } from "./platform/ws.ts";
import { instanceLayout } from "./proc/layout.ts";
import { ProcessService, type ProcessServiceOptions } from "./proc/service.ts";

export interface RuntimeOptions extends Omit<HelperOptions, "prepare" | "handlers" | "shutdown"> {
  /** `~/.opendots-remote`（3.4）。 */
  root: string;
  /** 进程管理的额外选项（测试用）。 */
  process?: Omit<ProcessServiceOptions, "layout" | "log">;
  /** clone 的额外选项（测试用：服务器环境、进度间隔）。 */
  clone?: Omit<CloneServiceOptions, "service" | "root" | "log">;
  /** 服务器上平台自己的环境（ws.* 里的平台 git 从里面挑白名单变量）。默认助手的 process.env（测试给临时 home）。 */
  env?: Readonly<Record<string, string | undefined>>;
}

export function createHelperRuntime(opts: RuntimeOptions): { helper: Helper; service: ProcessService; git: () => GitRunner | null } {
  const { root, process: procOpts, clone: cloneOpts, env, ...rest } = opts;
  const layout = instanceLayout(root, opts.instanceId);
  const service = new ProcessService({ ...procOpts, layout, log: opts.log });
  const clone = new CloneService({ ...cloneOpts, service, root, log: opts.log });
  const fsOps = new FsOps(layout, opts.log);
  let git: GitRunner | null = null;
  let probe: SandboxProbe | null = null;
  // 这次助手起来的时刻（服务器的时钟）：ws.unlockIndex 的 stale 模式只认早于它的锁（6.4）。
  const startedAtMs = Date.now();
  // 上一个助手的平台容器（它被 SIGKILL 时平台 git 可能还在）：prepare 里开始清，清完之前不跑平台 git。
  // 清完了、确认都结束了才为真（进程组方式确认不了，为假：重连后一个锁都不删，照 6.7 本机的规则）。
  let platformCleaned: Promise<boolean> = Promise.resolve(false);
  const helper = new Helper({
    ...rest,
    prepare: async (hello, facts) => {
      const r = await service.prepare(hello, facts);
      platformCleaned = service.backend.cleanupPlatform().catch((e: unknown) => {
        opts.log(`清上一次的平台容器失败：${e instanceof Error ? e.message : String(e)}`);
        return false;
      });
      return { isolation: r.isolation, forwardPort: null, cleanup: r.cleanup };
    },
    handlers: ({ mux, emit, hello }) => {
      git = new GitRunner({
        backend: () => service.backend,
        log: opts.log,
        settingsGit: hello.settings.paths.git ?? null,
        platformReady: platformCleaned,
        ...(procOpts?.killWaitMs === undefined ? {} : { killWaitMs: procOpts.killWaitMs }),
      });
      // worktree 的操作（G2）和 Dot 读服务器上的文件（D1，m7-spec 第 7 节）都在 WsOps 里，平台 git 用 git.run 的同一个 GitRunner
      const ws = new WsOps({ layout, git, log: opts.log, startedAtMs, platformClean: () => platformCleaned, ...(env ? { env } : {}) });
      const runner = git;
      probe = new SandboxProbe({
        layout,
        backend: () => service.backend,
        git: () => runner,
        killTree: (t, ms) => service.killTree(t, ms),
        platformReady: platformCleaned,
        log: opts.log,
        ...(procOpts?.killWaitMs === undefined ? {} : { killWaitMs: procOpts.killWaitMs }),
      });
      return {
        ...service.handlers({ mux, emit }),
        ...fsOps.handlers(),
        "git.run": git.handler(mux),
        ...ws.handlers(),
        // W1（8.3）：沙箱探测
        "sandbox.probe": probe.handler(),
        "project.clone": clone.handler({ hello, emit }),
      };
    },
    // 先等平台 git 结束、清平台容器，再交给进程管理收尾（它最后放锁）
    shutdown: async () => {
      // 沙箱探测先停（它也在平台容器里跑），再等平台 git
      await probe?.shutdown().catch((e: unknown) => opts.log(`沙箱探测收尾出错：${e instanceof Error ? e.message : String(e)}`));
      await git?.shutdown().catch((e: unknown) => opts.log(`平台 git 收尾出错：${e instanceof Error ? e.message : String(e)}`));
      await service.shutdown();
    },
  });
  return { helper, service, git: () => git };
}
