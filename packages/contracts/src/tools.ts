// SPDX-License-Identifier: GPL-3.0-or-later
// 专业 Dot 在里程碑 1 的工具参数（m1-spec 3.5、design.md 6.2）。
// 一份 zod 定义，同时生成 pi 要的 JSON Schema 和 OpenAPI 文档。
import { z } from "zod";
import { AgentPreset, SendMode } from "./enums.ts";

const S = z.string();

export const DotTools = {
  capabilities: {
    description:
      "查询可用的外部智能体、模型、你绑定的项目和工作区、剩余并发名额、账号是否受限、你的权限上限。默认返回简短列表。",
    parameters: z.object({ query: S.optional().describe("可选：按名字搜索项目或工作区") }),
  },
  agent_spawn: {
    description:
      "派一个 Agent 去干活，派完就走：立刻返回 Agent 编号和状态，结果之后作为投递送回。完全访问或联网的 Agent 要先等用户批准。",
    parameters: z.object({
      title: S.describe("一句话说明这个 Agent 做什么"),
      brief: S.describe("任务简报：目标、背景、验收标准、要交回什么"),
      workspaceId: S.describe("工作区编号（capabilities 或 workspace_request 返回的）"),
      workOrderId: S.optional().describe("所属任务单"),
      preset: AgentPreset.describe("read_only 只读；workspace_write 工作区可写；full_access 完全访问（要用户批准）"),
      network: z.boolean().optional().describe("是否联网（要用户批准），默认 false"),
      model: S.optional().describe("外部智能体用的模型，不填用默认"),
      reasoningEffort: S.optional(),
      changeScope: z.array(S).optional().describe("预计要改的路径（glob），用于改动范围检查"),
      allowSharedWrite: z.boolean().optional().describe("确认和同一工作区里其他可写 Agent 改的文件不重叠时才设 true"),
      dedupeKey: S.optional().describe("语义去重键：同一件事别派两次"),
    }),
  },
  agent_send: {
    description:
      "给 Agent 发消息。queue：这一轮收尾后发；steer：插话，尽快送进它的上下文；interrupt_then_send：先中断这一轮，再发。Agent 在等审批或收尾时，消息先存着。",
    parameters: z.object({ agentId: S, text: S, mode: SendMode.optional() }),
  },
  agent_stop: {
    description: "停止 Agent：结束它的整棵进程树。立刻返回 stopping，确认停下后作为投递送回。",
    parameters: z.object({ agentId: S, reason: S.optional() }),
  },
  agent_list: {
    description: "列出你的 Agent 和它们的状态。",
    parameters: z.object({ workOrderId: S.optional(), status: S.optional() }),
  },
  agent_read: {
    description:
      "分页读某个 Agent 的内容：messages 消息、timeline 执行过程、changes 改动统计、doc_diff 文档类文件的 diff、report 某一轮汇报全文。每次最多约 3 万字。不返回源码。",
    parameters: z.object({
      agentId: S,
      what: z.enum(["messages", "timeline", "changes", "doc_diff", "report"]),
      turnId: S.optional().describe("report 时指定轮次，不填为最近一轮"),
      path: S.optional().describe("doc_diff 时指定文档路径"),
      cursor: S.optional().describe("分页游标"),
    }),
  },
  agent_answer: {
    description: "回答 Agent 的提问；cancel 为 true 时撤销一条过时的提问。不能批审批。",
    parameters: z.object({ requestId: S, answer: S.optional(), cancel: z.boolean().optional() }),
  },
  workspace_request: {
    description:
      "申请工作区：worktree 新开一个 git worktree（自动批准，可以指定起点分支和短名）；existing_dir 用一个已有目录（要用户批准）；project_root 直接用项目根目录。",
    parameters: z.object({
      projectId: S,
      kind: z.enum(["worktree", "existing_dir", "project_root"]),
      baseRef: S.optional().describe("worktree 的起点分支或提交，不填用默认分支"),
      shortName: S.optional().describe("worktree 分支名里的短名"),
      workOrderId: S.optional(),
      path: S.optional().describe("existing_dir 的目录"),
      reason: S.optional(),
    }),
  },
  workspace_read: {
    description:
      "只读查看绑定的工作区：tree 目录树、files 文件清单、branches 分支、log 提交记录、diffstat 改动统计、doc_toc 文档目录、doc_section 文档章节。不读源码。",
    parameters: z.object({
      workspaceId: S,
      op: z.enum(["tree", "files", "branches", "log", "diffstat", "doc_toc", "doc_section"]),
      path: S.optional().describe("子目录，或文档路径"),
      section: S.optional().describe("doc_section 的章节编号（来自 doc_toc）"),
      from: S.optional().describe("diffstat 的起点"),
      to: S.optional().describe("diffstat 的终点"),
      limit: z.number().int().positive().optional(),
    }),
  },
  work_order_open: {
    description: "把用户直接交代的事登记成一张任务单（来源为用户），可以同时给出计划。",
    parameters: z.object({
      title: S,
      description: S.optional(),
      plan: z
        .array(z.object({ id: S.optional(), title: S, dependsOn: z.array(S).optional(), notes: S.optional() }))
        .optional(),
    }),
  },
  work_order_read: {
    description: "查看你的任务单和计划。不填编号时列出在办的。",
    parameters: z.object({ workOrderId: S.optional() }),
  },
  work_order_update: {
    description:
      "更新任务单：汇报进度（progress）、要求补充信息（status=input_required）、转回进行中（working）、交回结果（completed / partially_completed / failed，带 result）。不能取消任务单。",
    parameters: z.object({
      workOrderId: S,
      status: z.enum(["working", "input_required", "completed", "partially_completed", "failed"]).optional(),
      progress: S.optional(),
      inputRequired: S.optional(),
      result: S.optional(),
    }),
  },
  plan_update: {
    description:
      "维护任务单的计划：给出完整的步骤列表（步骤、依赖、负责的 Agent、状态）。带 id 的沿用原步骤，没写的字段不变；不在列表里的步骤会被删掉。依赖不能指向自己或绕成环。某一步的依赖全部完成（done 或 skipped）后，平台会提醒你可以开始它，派不派由你决定。",
    parameters: z.object({
      workOrderId: S,
      steps: z.array(
        z.object({
          id: S.optional(),
          title: S,
          status: z.enum(["pending", "in_progress", "done", "blocked", "skipped"]).optional(),
          dependsOn: z.array(S).optional(),
          agentIds: z.array(S).optional(),
          notes: S.optional(),
        }),
      ),
    }),
  },
  branch_merge: {
    description:
      "请平台把一个分支合并到目标分支：先在临时 worktree 里跑检查，通过才合并。立刻返回，结果之后作为投递送回；有冲突或检查失败时交回给你。",
    parameters: z.object({
      projectId: S,
      sourceBranch: S,
      targetBranch: S.optional().describe("不填用项目默认分支"),
      workOrderId: S.optional(),
    }),
  },
  ask_user: {
    description: "向用户提问，进用户的收件箱。立刻返回，用户的回答之后作为投递送回。",
    parameters: z.object({ question: S, options: z.array(S).optional(), workOrderId: S.optional() }),
  },
} as const;

export type DotToolName = keyof typeof DotTools;
export type DotToolParams<N extends DotToolName> = z.infer<(typeof DotTools)[N]["parameters"]>;

/** 生成 pi 工具要的 JSON Schema。 */
export function dotToolJsonSchemas(): { name: DotToolName; description: string; parameters: unknown }[] {
  return (Object.keys(DotTools) as DotToolName[]).map((name) => ({
    name,
    description: DotTools[name].description,
    parameters: z.toJSONSchema(DotTools[name].parameters, { target: "draft-7" }),
  }));
}
