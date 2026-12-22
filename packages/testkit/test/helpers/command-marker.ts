// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, watch } from "node:fs";
import { basename, dirname } from "node:path";
import type { CheckRun } from "@opendots/contracts";
import type { Scenario } from "../../src/scenario.ts";

type Target = { kind: "init"; workspaceId: string } | { kind: "check"; agentId: string };

/** 供只有一条初始化或检查命令的场景使用。命令需要保持运行，测试才能停止它或模拟崩溃。 */
export function waitForCommandMarker(sc: Scenario, target: Target, path: string): Promise<void> {
  return waitForMarker(path, (notify) => sc.app.bus.subscribe(notify), () => {
    const runs = sc.find("checkRuns", target);
    if (runs.length > 1) throw new Error("等待启动标记时匹配到多次命令执行");
    const run = runs[0];
    if (run?.status !== "running") return run;
    // 子进程可能在 process.started 提交前就写好标记。停止和崩溃恢复都需要先登记进程。
    const owner = target.kind === "check"
      ? { ownerKind: "check_run", ownerId: run.id }
      : { ownerKind: "workspace", ownerId: target.workspaceId };
    return sc.find("processes", { ...owner, status: "running" }).length ? run : undefined;
  });
}

type Run = Pick<CheckRun, "status"> & { results: readonly { outputTail: string }[] };

export async function waitForMarker(
  path: string,
  subscribe: (notify: () => void) => () => void,
  current: () => Run | undefined,
  timeoutMs = 30_000,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const name = basename(path);
  function check() {
    try {
      const run = current();
      if (!run) return;
      if (run.status !== "running") {
        const output = run.results.map((result) => result.outputTail).join("\n").slice(-1000);
        reject(new Error(`等待 ${name} 时命令已结束（${run.status}）\n${output}`));
      } else if (existsSync(path)) {
        resolve();
      }
    } catch (error) {
      reject(error);
    }
  }

  const watcher = watch(dirname(path), check);
  watcher.on("error", reject);
  const timer = setTimeout(() => reject(new Error(`等待命令启动标记 ${name} 超时`)), timeoutMs);
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = subscribe(check);
    // 注册监听前，进程可能已经创建了文件或执行失败。
    check();
    await promise;
  } finally {
    clearTimeout(timer);
    watcher.close();
    unsubscribe?.();
  }
}
