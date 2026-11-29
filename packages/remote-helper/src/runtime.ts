// SPDX-License-Identifier: GPL-3.0-or-later
// 把 H2 的进程管理和 R1 的转发端口接进 H1 的运行框架（prepare / handlers / shutdown 三个钩子）。main.ts 和测试都用这里。
// - prepare：进程管理先拿单实例锁、清理上一次留下的（4.4），再开转发端口（5.1），端口放进 HELLO。
// - handlers：转发端口从这时起收连接（之前来的直接关），再建进程管理的各个 op。
// - shutdown（4.3）：先关转发端口的监听和还开着的转发连接（第 1 步），再交给进程管理收尾（第 2～5 步）。
import { IngressForwarder } from "./forward/ingress.ts";
import { fsList } from "./fs/list.ts";
import { hostEnvHandlers } from "./hostenv.ts";
import { Helper, type HelperOptions } from "./helper.ts";
import { instanceLayout } from "./proc/layout.ts";
import { ProcessService, type ProcessServiceOptions } from "./proc/service.ts";

export interface RuntimeOptions extends Omit<HelperOptions, "prepare" | "handlers" | "shutdown"> {
  /** `~/.opendots-remote`（3.4）。 */
  root: string;
  /** 进程管理的额外选项（测试用）。 */
  process?: Omit<ProcessServiceOptions, "layout" | "log">;
  /** 转发端口能不能用（测试用；默认 1024～65535、不在 fetch 的禁用表里）。 */
  ingressPortOk?: (port: number) => boolean;
}

export function createHelperRuntime(opts: RuntimeOptions): { helper: Helper; service: ProcessService; ingress: IngressForwarder } {
  const { root, process: procOpts, ingressPortOk, ...rest } = opts;
  const layout = instanceLayout(root, opts.instanceId);
  const service = new ProcessService({ ...procOpts, layout, log: opts.log });
  const ingress = new IngressForwarder({ log: opts.log, ...(ingressPortOk ? { portOk: ingressPortOk } : {}) });
  const helper = new Helper({
    ...rest,
    prepare: async (hello, facts) => {
      const r = await service.prepare(hello, facts);
      const forwardPort = await ingress.start();
      return { isolation: r.isolation, forwardPort, cleanup: r.cleanup };
    },
    handlers: ({ mux, emit }) => {
      ingress.attach(mux);
      // fs.list：只读，给本机现列拒绝读取清单（8.4）；hostEnv.*：服务器上的电脑任务环境（11.2）
      return { ...service.handlers({ mux, emit }), "fs.list": (params) => fsList(params), ...hostEnvHandlers(layout.instanceDir) };
    },
    shutdown: async () => {
      await ingress.close().catch((e: unknown) => opts.log(`关转发端口出错：${e instanceof Error ? e.message : String(e)}`));
      await service.shutdown();
    },
  });
  return { helper, service, ingress };
}
