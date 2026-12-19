// SPDX-License-Identifier: GPL-3.0-or-later
// 写操作（routes.ts 的 COMMAND_ROUTES）。请求体就是命令的 payload，路径参数和服务端补上的字段不用传。
// 请求体的类型取自 contracts 里命令 schema 的输入类型，和服务端校验的是同一份。
import { useRef } from "react";
import { ApiRequestError } from "./client.ts";
import { useMutation } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";
import type { CommandBody, CommandResponse, CommandType, ModelProfile, SendMode } from "@opendots/contracts";
import type { CommandMethod } from "./client.ts";
import { useServices } from "./services.ts";
import { ReadOnlyError, useReadOnly } from "../lib/readOnly.ts";

type CommandInput = (typeof CommandBody)["_zod"]["input"];
/** 命令 payload 的输入类型（带默认值的字段可以不传）。 */
export type InputOf<T extends CommandType> = Extract<CommandInput, { type: T }>["payload"];

export interface CommandSpec {
  method: CommandMethod;
  path: string;
  body?: Record<string, unknown>;
}

const e = encodeURIComponent;
const post = (path: string, body?: Record<string, unknown>): CommandSpec => ({ method: "POST", path, body: body ?? {} });

export const commands = {
  skillImport: (pkg: Record<string, unknown>) => post("/skills", { package: pkg }),
  skillEnable: (id: string, enabled: boolean) => post(`/skills/${e(id)}/enabled`, { enabled }),
  modelProfileSave: (profile: ModelProfile) => post("/model-profiles", { profile }),
  modelProfileDelete: (id: string): CommandSpec => ({ method: "DELETE", path: `/model-profiles/${e(id)}` }),
  workflowPropose: (b: InputOf<"workflow.propose">) => post("/workflows", b),
  workflowAdvance: (id: string, b: Omit<InputOf<"workflow.advance">, "workflowId">) => post(`/workflows/${e(id)}/advance`, b),
  workflowCancel: (id: string, b: Omit<InputOf<"workflow.cancel">, "workflowId">) => post(`/workflows/${e(id)}/cancel`, b),
  projectCreate: (b: InputOf<"project.create">) => post("/projects", b),
  projectUpdate: (projectId: string, b: Omit<InputOf<"project.update">, "projectId">): CommandSpec => ({
    method: "PATCH",
    path: `/projects/${e(projectId)}`,
    body: b,
  }),
  commandConfigPropose: (projectId: string, b: Omit<InputOf<"command_config.propose">, "projectId">) =>
    post(`/projects/${e(projectId)}/command-configs`, b),
  workspaceRemove: (workspaceId: string): CommandSpec => ({ method: "DELETE", path: `/workspaces/${e(workspaceId)}` }),
  workspaceReinit: (workspaceId: string) => post(`/workspaces/${e(workspaceId)}/reinit`),
  /** 你新开 worktree（m2-spec 6.1），不用批准；结果是 { workspaceId, status: "creating" }。 */
  workspaceCreate: (b: InputOf<"workspace.create">) => post("/workspaces", b),
  dotCreate: (b: InputOf<"dot.create">) => post("/dots", b),
  dotUpdate: (dotId: string, b: Omit<InputOf<"dot.update">, "dotId">): CommandSpec => ({
    method: "PATCH",
    path: `/dots/${e(dotId)}`,
    body: b,
  }),
  dotArchive: (dotId: string) => post(`/dots/${e(dotId)}/archive`, { confirm: true } satisfies Omit<InputOf<"dot.archive">, "dotId">),
  dotPause: (dotId: string) => post(`/dots/${e(dotId)}/pause`),
  dotResume: (dotId: string) => post(`/dots/${e(dotId)}/resume`),
  dotRetry: (dotId: string) => post(`/dots/${e(dotId)}/retry`),
  dotNewSession: (dotId: string) => post(`/dots/${e(dotId)}/sessions`),
  dotSend: (dotId: string, text: string) =>
    post(`/dots/${e(dotId)}/messages`, { text } satisfies Omit<InputOf<"dot.message.send">, "dotId">),
  workOrderCancel: (workOrderId: string, reason = "") =>
    post(`/work-orders/${e(workOrderId)}/cancel`, { reason } satisfies Omit<InputOf<"work_order.cancel">, "workOrderId" | "by">),
  agentSend: (agentId: string, text: string, mode: SendMode) =>
    post(`/agents/${e(agentId)}/messages`, { text, mode } satisfies Omit<InputOf<"agent.message.send">, "agentId" | "from">),
  agentInterrupt: (agentId: string) => post(`/agents/${e(agentId)}/interrupt`),
  agentStop: (agentId: string, reason = "") =>
    post(`/agents/${e(agentId)}/stop`, { reason } satisfies Omit<InputOf<"agent.stop">, "agentId" | "by">),
  agentReopen: (agentId: string) => post(`/agents/${e(agentId)}/reopen`),
  agentEnvironmentClean: (agentId: string) => post(`/agents/${e(agentId)}/host-environment/clean`),
  /** 你直接新建 Agent（m2-spec 6.1）：提交表单就是批准；结果是 { agentId, status, queuedReason }。 */
  agentCreate: (b: InputOf<"agent.create">) => post("/agents", b),
  /** 交给 Dot 接管（m2-spec 6.3）。 */
  agentHandover: (agentId: string, b: Omit<InputOf<"agent.handover">, "agentId">) => post(`/agents/${e(agentId)}/handover`, b),
  /** 归档（m2-spec 6.4）：结果是 { agentId, status }，status 为 stopping 时停下后才归档。 */
  agentArchive: (agentId: string) => post(`/agents/${e(agentId)}/archive`),
  infoStop: (infoTaskId: string) => post(`/info-tasks/${e(infoTaskId)}/stop`),
  /** answers：一次问几个问题的提问，按 q0～q3 分别回答（m4-spec 5.7）。 */
  requestRespond: (requestId: string, answer: { optionId?: string | null; text?: string | null; answers?: InputOf<"request.respond">["answers"] }) =>
    post(`/requests/${e(requestId)}/respond`, {
      optionId: answer.optionId ?? null,
      text: answer.text ?? null,
      ...(answer.answers ? { answers: answer.answers } : {}),
    } satisfies Omit<InputOf<"request.respond">, "requestId" | "by">),
  /** 不跑检查直接合并（m4-spec 第 10 节，只有你能发）。 */
  mergeSkipChecks: (mergeId: string) => post(`/merges/${e(mergeId)}/skip-checks`),
  notificationRead: (notificationId: string) => post(`/notifications/${e(notificationId)}/read`),
  settingsUpdate: (patch: Record<string, unknown>): CommandSpec => ({
    method: "PATCH",
    path: "/settings",
    body: { patch } satisfies InputOf<"settings.update">,
  }),
  /** 服务端先加密再提交 secret.put，请求体只有明文值（D-72）。 */
  secretPut: (name: string, value: string): CommandSpec => ({ method: "PUT", path: `/secrets/${e(name)}`, body: { value } }),
  secretDelete: (name: string): CommandSpec => ({ method: "DELETE", path: `/secrets/${e(name)}` }),
  purgeLeak: (values: string[], secretNames: string[]) =>
    post("/maintenance/purge-leak", { values, secretNames } satisfies Omit<InputOf<"secret.purge_leak">, "report">),
  windowsSandboxSetup: () => post("/system/codex/windows-sandbox/setup"),
  // ---- 里程碑 3（m3-spec 3.6、5.3、7.12）：by、trigger 这些由服务端固定，这里不传 ----
  memoryCreate: (dotId: string, b: Omit<InputOf<"memory.create">, "dotId" | "by">) => post(`/dots/${e(dotId)}/memories`, b),
  memoryUpdate: (memoryId: string, b: Omit<InputOf<"memory.update">, "memoryId" | "by">): CommandSpec => ({
    method: "PATCH",
    path: `/memories/${e(memoryId)}`,
    body: b,
  }),
  memoryDelete: (memoryId: string, b: Omit<InputOf<"memory.delete">, "memoryId" | "by">) => post(`/memories/${e(memoryId)}/delete`, b),
  memoryRevert: (writeId: string, b: Omit<InputOf<"memory.revert">, "writeId">) => post(`/memory-writes/${e(writeId)}/revert`, b),
  userProfileUpdate: (b: Omit<InputOf<"user_profile.update">, "by">): CommandSpec => ({ method: "PATCH", path: "/user-profile", body: b }),
  /** "现在压缩"、"重试压缩"（m3-spec 7.12、7.9）。 */
  dotCompact: (dotId: string) => post(`/dots/${e(dotId)}/compact`),
  // ---- 里程碑 5（m5-spec 6.6、6.7、7.3） ----
  /** "今天放行"、"本月放行"：这个周期里不再按这种上限挡（dot.resume {overCap}）。 */
  dotResumeOverCap: (dotId: string, overCap: "daily" | "monthly") =>
    post(`/dots/${e(dotId)}/resume`, { overCap } satisfies Omit<InputOf<"dot.resume">, "dotId">),
  /** 任务单的花费预算，null 清掉（work_order.set_budget，只有你能调高）。 */
  workOrderSetBudget: (workOrderId: string, costUsd: number | null) =>
    post(`/work-orders/${e(workOrderId)}/budget`, { costUsd } satisfies Omit<InputOf<"work_order.set_budget">, "workOrderId">),
  /** 你直接建定时任务（author 是 user）。 */
  scheduleCreate: (b: Extract<InputOf<"schedule.create">, { dotId: string }>) => post("/schedules", b),
  /** 批准 Dot 的申请，可以先改（改了指令的 author 变成 user）。 */
  scheduleApprove: (fromRequestId: string, edits?: Extract<InputOf<"schedule.create">, { fromRequestId: string }>["edits"]) =>
    post("/schedules", edits && Object.keys(edits).length ? { fromRequestId, edits } : { fromRequestId }),
  scheduleUpdate: (scheduleId: string, b: Omit<InputOf<"schedule.update">, "scheduleId">) => post(`/schedules/${e(scheduleId)}/update`, b),
  schedulePause: (scheduleId: string) => post(`/schedules/${e(scheduleId)}/pause`),
  scheduleResume: (scheduleId: string) => post(`/schedules/${e(scheduleId)}/resume`),
  scheduleDelete: (scheduleId: string) => post(`/schedules/${e(scheduleId)}/delete`),
  // ---- 里程碑 6（m6-spec 4.7）：全局暂停、继续。via 由服务端固定成 web（托盘经控制通道提交），这里不传 ----
  /** 暂停所有工作：结果里有暂停的标记（paused）。 */
  platformPause: () => post("/platform/pause"),
  /** 继续：没暂停时回 409 invalid_state。 */
  platformResume: () => post("/platform/resume"),
  // ---- 里程碑 7（m7-spec 12.2、13.1）：机器的命令只有你在网页上能发（D-352） ----
  /** 登记：结果是 { machineId, instanceId }，登记后平台去拿主机指纹。 */
  machineCreate: (b: InputOf<"machine.create">) => post("/machines", b),
  /** 结果带 appliesOnReconnect：连着时改了别名、端口、设置，下次连接才生效。 */
  machineUpdate: (machineId: string, b: Omit<InputOf<"machine.update">, "machineId">): CommandSpec => ({
    method: "PATCH",
    path: `/machines/${e(machineId)}`,
    body: b,
  }),
  /** 结果是 { machineId, instanceId }：网页写出服务器上要手动删的目录。 */
  machineDelete: (machineId: string): CommandSpec => ({ method: "DELETE", path: `/machines/${e(machineId)}` }),
  machineConfirmHostKey: (machineId: string, fingerprints: string[]) =>
    post(`/machines/${e(machineId)}/confirm-host-key`, { fingerprints } satisfies Omit<InputOf<"machine.confirm_host_key">, "machineId">),
  machineConfirmIdentity: (machineId: string, identity: InputOf<"machine.confirm_identity">["identity"]) =>
    post(`/machines/${e(machineId)}/confirm-identity`, { identity } satisfies Omit<InputOf<"machine.confirm_identity">, "machineId">),
  machineConnect: (machineId: string) => post(`/machines/${e(machineId)}/connect`),
  machineDisconnect: (machineId: string) => post(`/machines/${e(machineId)}/disconnect`),
  /** processIds 是你确认时看到的那几个（4.5）。 */
  machineAbandonProcesses: (machineId: string, processIds: string[]) =>
    post(`/machines/${e(machineId)}/abandon-processes`, { processIds } satisfies Omit<InputOf<"machine.abandon_processes">, "machineId">),
  machineInstallClaudeSdk: (machineId: string) => post(`/machines/${e(machineId)}/install-claude-sdk`),
  machineRefresh: (machineId: string) => post(`/machines/${e(machineId)}/refresh`),
  /** 在服务器上 clone（m7-spec 第 10 节）：结果是 { machineId, targetPath, effectId }，进度按 effectId 在 GET /machines/:id/clones 里找。 */
  projectClone: (machineId: string, b: Omit<InputOf<"project.clone">, "machineId">) => post(`/machines/${e(machineId)}/clone`, b),
};

export interface UseCommandOptions<V> {
  /** 手动重试上一次未收到明确回执的请求时，沿用原命令编号。 */
  reuseUnknownReceipt?: boolean;
  /** 事件流断开时，命令成功后要手动刷新的查询。 */
  invalidate?: (v: V) => QueryKey[];
  onSuccess?: (res: CommandResponse, v: V) => void;
}

export function useCommand<V = void>(toSpec: (v: V) => CommandSpec, opts: UseCommandOptions<V> = {}) {
  const { api, live, queryClient } = useServices();
  // 只读模式（lib/readOnly.ts）：会提交命令的控件已经置灰，这里兜底，不发请求
  const readOnly = useReadOnly();
  const last = useRef<{ spec: string; id: string } | null>(null);
  return useMutation<CommandResponse, Error, V>({
    mutationFn: (v) => {
      if (readOnly) return Promise.reject(new ReadOnlyError());
      const s = toSpec(v);
      if (!opts.reuseUnknownReceipt) return api.command(s.method, s.path, s.body);
      const spec = JSON.stringify(s);
      const request = last.current?.spec === spec ? last.current : { spec, id: crypto.randomUUID() };
      last.current = request;
      return api.command(s.method, s.path, s.body, request.id).then((response) => {
        if (last.current === request) last.current = null;
        return response;
      }, (error) => {
        if (last.current === request && error instanceof ApiRequestError && error.status >= 400 && error.status < 500) last.current = null;
        throw error;
      });
    },
    onSuccess: (res, v) => {
      // 事件流实时的时候，命令产生的事件会自己更新缓存。
      if (!live.isLive()) for (const key of opts.invalidate?.(v) ?? []) void queryClient.invalidateQueries({ queryKey: key });
      opts.onSuccess?.(res, v);
    },
  });
}
