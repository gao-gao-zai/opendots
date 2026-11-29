// SPDX-License-Identifier: GPL-3.0-or-later
// 把 H2 的进程管理接进 H1 的运行框架（prepare / handlers / shutdown 三个钩子）。main.ts 和测试都用这里。
// L1 的 project.clone（clone.ts）用进程管理起 git、记运行记录，断线时由进程管理的收尾一起杀、删。
// 转发端口（R1）以后接在这里：prepare 里开、shutdown 里先关（4.3 第 1 步），再交给进程管理收尾。
import { CloneService, type CloneServiceOptions } from "./clone.ts";
import { Helper, type HelperOptions } from "./helper.ts";
import { instanceLayout } from "./proc/layout.ts";
import { ProcessService, type ProcessServiceOptions } from "./proc/service.ts";

export interface RuntimeOptions extends Omit<HelperOptions, "prepare" | "handlers" | "shutdown"> {
  /** `~/.opendots-remote`（3.4）。 */
  root: string;
  /** 进程管理的额外选项（测试用）。 */
  process?: Omit<ProcessServiceOptions, "layout" | "log">;
  /** clone 的额外选项（测试用：服务器环境、进度间隔）。 */
  clone?: Omit<CloneServiceOptions, "service" | "root" | "log">;
}

export function createHelperRuntime(opts: RuntimeOptions): { helper: Helper; service: ProcessService } {
  const { root, process: procOpts, clone: cloneOpts, ...rest } = opts;
  const service = new ProcessService({ ...procOpts, layout: instanceLayout(root, opts.instanceId), log: opts.log });
  const clone = new CloneService({ ...cloneOpts, service, root, log: opts.log });
  const helper = new Helper({
    ...rest,
    prepare: async (hello, facts) => {
      const r = await service.prepare(hello, facts);
      return { isolation: r.isolation, forwardPort: null, cleanup: r.cleanup };
    },
    handlers: ({ mux, emit, hello }) => ({ ...service.handlers({ mux, emit }), "project.clone": clone.handler({ hello, emit }) }),
    shutdown: () => service.shutdown(),
  });
  return { helper, service };
}
