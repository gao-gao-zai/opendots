// SPDX-License-Identifier: GPL-3.0-or-later
// 把 H2 的进程管理接进 H1 的运行框架（prepare / handlers / shutdown 三个钩子）。main.ts 和测试都用这里。
// 转发端口（R1）以后接在这里：prepare 里开、shutdown 里先关（4.3 第 1 步），再交给进程管理收尾。
// 平台 git（git.run）和文件操作（fs.*）由 G1 接进来：git.run 用进程管理的后端的平台容器。
import { Helper, type HelperOptions } from "./helper.ts";
import { FsOps } from "./platform/fs.ts";
import { GitRunner } from "./platform/git.ts";
import { instanceLayout } from "./proc/layout.ts";
import { ProcessService, type ProcessServiceOptions } from "./proc/service.ts";

export interface RuntimeOptions extends Omit<HelperOptions, "prepare" | "handlers" | "shutdown"> {
  /** `~/.opendots-remote`（3.4）。 */
  root: string;
  /** 进程管理的额外选项（测试用）。 */
  process?: Omit<ProcessServiceOptions, "layout" | "log">;
}

export function createHelperRuntime(opts: RuntimeOptions): { helper: Helper; service: ProcessService; git: () => GitRunner | null } {
  const { root, process: procOpts, ...rest } = opts;
  const layout = instanceLayout(root, opts.instanceId);
  const service = new ProcessService({ ...procOpts, layout, log: opts.log });
  const fsOps = new FsOps(layout, opts.log);
  let git: GitRunner | null = null;
  const helper = new Helper({
    ...rest,
    prepare: async (hello, facts) => {
      const r = await service.prepare(hello, facts);
      return { isolation: r.isolation, forwardPort: null, cleanup: r.cleanup };
    },
    handlers: ({ mux, emit, hello }) => {
      git = new GitRunner({
        backend: () => service.backend,
        log: opts.log,
        settingsGit: hello.settings.paths.git ?? null,
        ...(procOpts?.killWaitMs === undefined ? {} : { killWaitMs: procOpts.killWaitMs }),
      });
      return { ...service.handlers({ mux, emit }), ...fsOps.handlers(), "git.run": git.handler(mux) };
    },
    // 先等平台 git 结束、清平台容器，再交给进程管理收尾（它最后放锁）
    shutdown: async () => {
      await git?.shutdown().catch((e: unknown) => opts.log(`平台 git 收尾出错：${e instanceof Error ? e.message : String(e)}`));
      await service.shutdown();
    },
  });
  return { helper, service, git: () => git };
}
