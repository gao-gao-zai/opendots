// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Agent } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { formatBytes } from "../../lib/format.ts";
import { copyText } from "../../lib/clipboard.ts";
import { canCleanHostEnvironment, hostEnvironmentLabel, hostEnvironmentUnreachableText } from "./hostEnvironment.ts";

export interface HostEnvironmentView {
  agentId: string;
  environmentGeneration: number;
  state: string;
  path: string | null;
  workPath: string | null;
  outputPath: string | null;
  bytes: number | null;
  error: string | null;
  /** 里程碑 7（m7-spec 11.2、13.2）：服务器上的电脑任务，这台服务器现在连不上时是它的名字。老的服务端不带。 */
  unreachableMachine?: string | null;
}

export function HostEnvironment({ a }: { a: Agent }) {
  const { api, queryClient } = useServices();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const env = useQuery({
    queryKey: qk.agentHostEnvironment(a.id),
    queryFn: () => api.get<HostEnvironmentView>(`/agents/${encodeURIComponent(a.id)}/host-environment`),
    enabled: open,
  });
  const clean = useCommand(() => commands.agentEnvironmentClean(a.id), {
    invalidate: () => [qk.agent(a.id), qk.agentHostEnvironment(a.id)],
    onSuccess: () => {
      setConfirm(false);
      void queryClient.invalidateQueries({ queryKey: qk.agentHostEnvironment(a.id) });
    },
  });
  const snapshotState = a.hostEnvironment?.state ?? "preparing";
  // GET 现查目录，不修改实体；同代目录失踪或校验失败时优先展示异常。
  // 清理和重开可能先后抵达，只展示与实体同代、同状态的路径。
  const queried = env.data?.environmentGeneration === a.hostEnvironment?.generation ? env.data : null;
  const state = snapshotState === "ready" && queried && ["missing", "invalid"].includes(queried.state) ? queried.state : snapshotState;
  const data = queried?.state === state ? queried : null;
  // 服务器连不上（m7-spec 11.2）：路径、占用这时查不到，单独写一段提示，不当成目录出错
  const unreachable = queried?.unreachableMachine ?? null;
  const error = a.hostEnvironment?.error ?? (unreachable ? null : data?.error);
  const canClean = canCleanHostEnvironment(a) && state !== "invalid";
  return (
    <section className="card card-pad host-environment" aria-label="电脑任务工作文件">
      <h3 className="sec-title">电脑任务 · {hostEnvironmentLabel(state)}</h3>
      <p className="muted small">项目变更对比、Git 提交和项目检查不适用。实际操作和结果文件见时间线与汇报。</p>
      {error && <div className="notice danger">{error}</div>}
      {unreachable && <div className="notice">{hostEnvironmentUnreachableText(unreachable)}</div>}
      {state === "cleaned" && <p>消息和汇报已保留。重新打开时会分配新工作环境、新开会话接续；以前的工作文件不会恢复。</p>}
      {state === "missing" && <p className="notice danger">工作目录异常丢失。请恢复原文件，或{snapshotState === "ready" ? "先清理旧环境，再" : ""}使用“新环境重新打开”创建新的工作环境和会话。</p>}
      {state === "invalid" && <p className="notice danger">平台无法确认工作目录归属，无法安全使用或清理。请按上面的错误核对原目录。</p>}
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>查看工作目录与占用</summary>
        {open && env.isPending && <Loading />}
        <ErrorBox error={env.error} />
        {data && !unreachable && (
          <dl className="kv">
            <dt>环境</dt><dd>第 {data.environmentGeneration} 代</dd>
            <dt>工作目录</dt><dd>{data.workPath ? <><code>{data.workPath}</code> <Button onClick={async () => setCopied(await copyText(data.workPath!) ? "work" : "failed")}>{copied === "work" ? "已复制" : "复制路径"}</Button></> : "当前没有工作目录"}</dd>
            <dt>结果目录</dt><dd>{data.outputPath ? <code>{data.outputPath}</code> : "—"}</dd>
            <dt>工作文件占用</dt><dd>{formatBytes(data.bytes)}</dd>
          </dl>
        )}
        {copied === "failed" && <p className="small">复制失败，请选中路径手动复制。</p>}
      </details>
      {state !== "cleaned" && state !== "cleaning" && (
        <p><Button disabled={!canClean || clean.isPending} onClick={() => setConfirm(true)}>清理工作文件</Button> {!canClean && <span className="muted small">{state === "invalid" ? "目录校验通过后才能清理。" : "停止 Agent 并确认进程退出后才能清理。"}</span>}</p>
      )}
      <ConfirmDialog open={confirm} title="清理电脑任务工作文件" confirmLabel="清理工作文件" confirmVariant="danger" pending={clean.isPending || !canClean} error={clean.error} onConfirm={() => clean.mutate()} onCancel={() => { setConfirm(false); clean.reset(); }}>
        <p>将删除这个 Agent 当前环境的专用工作目录及结果文件，不能撤销。消息和汇报会保留；请先取走需要的文件。</p>
      </ConfirmDialog>
    </section>
  );
}
