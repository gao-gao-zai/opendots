// SPDX-License-Identifier: GPL-3.0-or-later
import { ModelRole } from "./skills.ts";
import { WorkflowProposeInput, WorkflowAdvanceInput, WorkflowCancelInput } from "./workflow.ts";
// Dot 的工具参数（m1-spec 3.5、m2-spec 3.1、3.2、design.md 6.2）。
// 一份 zod 定义，同时生成 pi 要的 JSON Schema 和 OpenAPI 文档。
// 工具集按身份分两张表：SpecialistDotTools、ChiefDotTools。两种身份都一样的工具只定义一次，两张表引用同一份。
// SpecialistDotToolsV1 是里程碑 1 的工具集原样冻结（toolsetVersion 1）：M1 留下的会话和第 0 步新开的会话都用它，
// 交给模型的 JSON Schema 一个字节都不变（m2-spec 3.6）。
import { z } from "zod";
import { AgentTarget, AgentTargetV8, validateAgentTarget } from "./agent-target.ts";
import { AgentPreset, DotMailKind, LegacyAgentPreset, DotRole, InfoMode, MemoryOrigin, MemoryType, SendMode, WorkOrderOrigin, WorkOrderStatus } from "./enums.ts";

const S = z.string();

/** 里程碑 1 的专业 Dot 工具集（toolsetVersion 1），冻结不改。 */
export const SpecialistDotToolsV1 = {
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
      // 工具集第 1～3 版只有三个老预设（m4-spec 8.1）：AgentPreset 加了 ask，这里用冻结的 LegacyAgentPreset，JSON Schema 不变。
      preset: LegacyAgentPreset.describe("read_only 只读；workspace_write 工作区可写；full_access 完全访问（要用户批准）"),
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

const V1 = SpecialistDotToolsV1;

// ---------- 两种身份共用的工具（m2-spec 3.1）：只定义一次 ----------

const refsParam = z
  .object({
    branches: z.array(S).optional(),
    commits: z.array(S).optional(),
    paths: z.array(S).optional(),
    agentIds: z.array(S).optional(),
  })
  .describe("引用：分支、提交、文件路径、Agent 编号。每项最多 50 条，每条不超过 300 字");
const decisionsParam = z.array(S).describe("待对方拍板的问题，最多 10 条，每条不超过 500 字");
const forwardReportsParam = z
  .array(z.object({ agentId: S, turnId: S.optional().describe("不填为这个 Agent 最近一份有汇报的轮次") }))
  .describe("原样转交 Agent 的原始报告（平台不经你改写，直接转给对方）");

const ask_user = {
  description: "向用户提问，进用户的收件箱。立刻返回，用户的回答之后作为投递送回。",
  parameters: z.object({ question: S, options: z.array(S).optional(), workOrderId: S.optional() }),
};

const dot_send = {
  description:
    "给另一个 Dot 发一条求助（help）或通知（notice），送达后立刻返回。只用来求助和通知：派活、转派任务单、转交审批都不能用它。同一对 Dot 每小时有条数上限；回复链太长会被拒绝，这时先用 ask_user 问用户。",
  parameters: z.object({
    toDotId: S.describe("收件的 Dot 编号（从名册或 capabilities 取）"),
    kind: DotMailKind.describe("help 求助；notice 通知"),
    title: S.describe("标题，不超过 200 字"),
    body: S.describe("正文，不超过 8000 字"),
    workOrderId: S.optional().describe("关联的任务单：你办理的或你下发的"),
    decisionsNeeded: decisionsParam.optional(),
    refs: refsParam.optional(),
    forwardReports: forwardReportsParam.optional().describe("只有专业 Dot 能带：附上你的 Agent 的原始报告"),
    replyToMailId: S.optional().describe("回复哪一条消息（那条消息的收件方必须是你）"),
  }),
};

const info_search = {
  description:
    "派一个内置的信息搜集 Agent 去查资料，派完就走：立刻返回编号，结果之后作为投递送回。mode=web 只联网（搜索、抓取网页），mode=local 只读本地文件，一次只能选一种。它只读、没有副作用，但会花信息搜集模型的 token。联网的问题会作为搜索词发出去，不要放本地读到的代码、文件内容和用户的私人信息。",
  parameters: z.object({
    mode: InfoMode.describe("web 联网；local 读本地文件"),
    question: S.describe("要搜集什么、交回什么。web 模式要短（默认不超过 2000 字）"),
    workspaceIds: z.array(S).optional().describe("只有专业 Dot、只在 local 模式：要读的工作区，不填用绑定项目的项目目录"),
    paths: z.array(S).optional().describe("local 模式：在范围里再限定的路径或 glob"),
    workOrderId: S.optional().describe("挂到哪张任务单上"),
    dedupeKey: S.optional().describe("语义去重键：同一件事别查两次"),
  }),
};

const info_read = {
  description: "分页读一次信息搜集的结果全文，每页约 3 万字。只能看你发起的、已经结束的任务。",
  parameters: z.object({ infoTaskId: S, page: z.number().int().positive().optional() }),
};

// ---------- 记忆工具（m3-spec 5.2）：两种 Dot 都有，只能操作自己的 ----------
// 长度上限写成字面量（标题 80、描述 200、理由 200、正文 20000）；可调的上限（settings.memory）由决策函数再按设置核对。

const memoryTypeParam = MemoryType.describe(
  "preference 偏好和约定；fact 事实和现状；procedure 做法和步骤；lesson 教训；reference 去哪里找",
);
const memoryOriginParam = MemoryOrigin.describe(
  "内容从哪来：user 用户说的；self 你自己总结的；agent Agent 汇报的；dot 其他 Dot 说的；external 网页、文档、信息搜集结果等外部内容",
);
const memoryReasonParam = S.max(200).describe("为什么写，一行，不超过 200 字（会进记忆的修改历史）");

const memory_create = {
  description:
    "新建一条你自己的记忆（长期笔记，跨压缩、跨会话都在）。记以后还用得上、又不在任务单和状态板里的东西；不记密钥、令牌、大段外部原文和代码。同一件事已有记忆时用 memory_update 改原来那条，不要重复建。系统提示词里的记忆索引在会话中途不刷新。",
  parameters: z.object({
    type: memoryTypeParam,
    title: S.max(80).describe("标题，一行，不超过 80 字；同一个 Dot 里不能重名"),
    description: S.max(200).describe("一句话说明，一行，不超过 200 字（索引里只放标题和这一句）"),
    body: S.max(20_000).describe("正文，Markdown"),
    origin: memoryOriginParam.optional().describe("内容从哪来，默认 self。用户的偏好只在用户（source=user）说过时写 user"),
    originRef: S.optional().describe("来源的编号（ag_、wo_、inf_、dot_、dlv_ 开头），没有就不填"),
    reason: memoryReasonParam,
  }),
};

const memory_update = {
  description: "修改你自己的一条记忆：只给要改的字段，正文整段替换。memoryId 照抄记忆索引、搜索结果或工具结果里的编号。",
  parameters: z.object({
    memoryId: S.describe("记忆编号（mem_ 开头）"),
    type: memoryTypeParam.optional(),
    title: S.max(80).optional().describe("新标题，一行，不超过 80 字"),
    description: S.max(200).optional().describe("新的一句话说明，一行，不超过 200 字"),
    body: S.max(20_000).optional().describe("新正文，整段替换"),
    origin: memoryOriginParam.optional(),
    originRef: S.optional().describe("来源的编号（ag_、wo_、inf_、dot_、dlv_ 开头）"),
    reason: memoryReasonParam,
  }),
};

const memory_delete = {
  description: "删除你自己的一条记忆。用户可以在网页上恢复。",
  parameters: z.object({ memoryId: S.describe("记忆编号（mem_ 开头）"), reason: memoryReasonParam }),
};

const memory_view = {
  description: "读你自己的一条记忆的全文。删掉的照样能看。",
  parameters: z.object({ memoryId: S.describe("记忆编号（mem_ 开头）") }),
};

const memory_search = {
  description:
    "在你自己的记忆里全文搜索标题、描述和正文：多个词用空格隔开，要全部包含。返回每条一行（和记忆索引的格式一样）加命中的片段；全文用 memory_view 读。",
  parameters: z.object({
    query: S.min(1).max(200).describe("要找的词，1～200 字"),
    type: memoryTypeParam.optional().describe("只找这一类"),
    limit: z.number().int().min(1).max(20).optional().describe("最多返回几条，默认 10，最多 20"),
  }),
};

// ---------- 定时任务（m5-spec 7.3）：两种 Dot 都有，只能给自己建 ----------

const scheduleParam = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("once"), at: S.describe("本地时间，格式 YYYY-MM-DDTHH:MM，按 timezone 解释") }),
    z.object({
      kind: z.literal("interval"),
      everyMinutes: z.number().int().positive().describe("间隔分钟数，不小于设置里的最小间隔（默认 60）"),
      anchor: S.optional().describe("从什么时候起算（UTC 的 ISO 时间），不填为现在"),
    }),
    z.object({
      kind: z.literal("daily"),
      times: z.array(S).describe("每天的时刻，HH:MM，1～4 个"),
      weekdays: z.array(z.number().int()).optional().describe("只在这些天：1=周一……7=周日，不填为每天"),
    }),
  ]);

/**
 * 参数是一个对象（m5-spec 7.3 的两种写法合在一起）：模型接口要求工具参数的顶层是 object，不能是 oneOf。
 * create 要 title、instruction、schedule；cancel 要 scheduleId 或 requestId。缺了由决策函数拒绝，写明正确格式。
 */
const schedule_request = {
  description:
    "申请一个定时任务（action=create，要用户批准，立刻返回申请编号），或者撤销你自己建的定时任务、你自己还没批的申请（action=cancel，立刻生效）。到点时平台把指令原样投给你。只能给你自己建；用户建的、用户改过指令的，你不能撤销。",
  parameters: z.object({
    action: z.enum(["create", "cancel"]).describe("create 申请新的；cancel 撤销"),
    title: S.optional().describe("create 必填：标题，一行，不超过 120 字"),
    instruction: S.optional().describe("create 必填：到点时投给你的指令原文，不超过 2000 字"),
    schedule: scheduleParam.optional().describe("create 必填：什么时候。once 一次；interval 每隔几分钟；daily 每天（或每周几）的几个时刻"),
    timezone: S.optional().describe("create：IANA 时区名，比如 Asia/Shanghai；不填用平台的时区"),
    catchUp: z.enum(["once", "skip"]).optional().describe("create：停机错过了怎么办，once 补一次（默认），skip 跳过"),
    scheduleId: S.optional().describe("cancel：要撤销的定时任务（sch_ 开头）"),
    requestId: S.optional().describe("cancel：要撤销的申请（req_ 开头）"),
    reason: S.describe("create：为什么需要它（用户批准时看）；cancel：为什么撤销"),
  }),
};

const budgetUsdParam = z.number().positive().optional().describe("这张任务单的花费预算（美元），只算名下有计量的 Agent 和信息搜集");

// ---------- 专业 Dot（m2-spec 3.2"专业 Dot 的工具增量"） ----------

/**
 * 专业 Dot 的工具集（toolsetVersion 5）：M1 的工具加上新参数和新工具，新参数都是可选的；
 * 里程碑 3 在末尾加了五个记忆工具（m3-spec 5.1）；里程碑 4 给 agent_spawn 加了 agent 参数和"每步审批"（m4-spec 8.1），agent_answer 写明几个问题按 q0、q1… 编号分别回答（5.7）。
 * 里程碑 5 在末尾加了 schedule_request，work_order_open 加了 budgetUsd（m5-spec 7.3、6.7）。
 * 旧版的会话还用它们开会话时存下的 JSON Schema；这里的参数是旧版的超集，旧版的调用照样解析得了。
 */
export const SpecialistDotToolsV5 = {
  capabilities: {
    description:
      "查询可用的外部智能体（各自的模型、档位、能力差异）、你绑定的项目和工作区、剩余并发名额、账号是否受限、你的权限上限，以及其他 Dot 的名册（给 dot_send 用）和信息搜集的情况。默认返回简短列表。",
    parameters: V1.capabilities.parameters,
  },
  agent_spawn: {
    description:
      "派一个 Agent 去干活，派完就走：立刻返回 Agent 编号和状态，结果之后作为投递送回。用哪家外部智能体由 agent 参数选，不填用默认的。" +
      "派出的 Agent 不经批准就能联网、或者能读到用户所有的文件的，要先等用户批准（各外部智能体每档的实际约束见 capabilities）。" +
      "外部智能体不支持请求的档位时，降到它支持的更严的一档，结果里写实际用的档位；没有更严的就拒绝。" +
      "总 Dot 下发、你还没接受的任务单，不能为它派 Agent。",
    parameters: V1.agent_spawn.parameters.extend({
      agent: S.optional().describe("外部智能体的名字（capabilities 里列的），不填用设置里的默认"),
      preset: AgentPreset.describe(
        "read_only 只读；ask 每步审批（写文件、跑会改东西的命令每一步都要用户批准）；workspace_write 工作区可写；full_access 完全访问（要用户批准）",
      ),
      network: z.boolean().optional().describe("是否联网，默认 false。打开了要用户批准；关不住网的外部智能体不管填什么都能联网"),
      model: S.optional().describe("模型，不填用这个外部智能体的默认；要在 capabilities 列出的它的模型里"),
    }),
  },
  agent_send: V1.agent_send,
  agent_stop: V1.agent_stop,
  agent_list: V1.agent_list,
  agent_read: V1.agent_read,
  agent_answer: {
    description:
      `${V1.agent_answer.description}一次问了几个问题的，按问题的顺序从 q0 编号分别回答：每个问题另起一行，以编号开头，` +
      "比如\"q0: 中文\\nq1: README.md, CHANGELOG.md\"，一个回答可以接着占几行，直到下一个编号；每个问题都要回答。",
    parameters: V1.agent_answer.parameters,
  },
  workspace_request: {
    description: `${V1.workspace_request.description}总 Dot 下发、你还没接受的任务单，不能为它申请。`,
    parameters: V1.workspace_request.parameters,
  },
  workspace_read: V1.workspace_read,
  work_order_open: {
    description:
      "把用户直接交代的事登记成一张任务单（来源为用户），可以同时给出计划。用户交给你、还没挂任务单的 Agent，用 adoptAgentIds 挂到这张单上。",
    parameters: V1.work_order_open.parameters.extend({
      adoptAgentIds: z.array(S).optional().describe("把交给你、还没挂任务单的 Agent 挂到这张新单上"),
      budgetUsd: budgetUsdParam,
    }),
  },
  work_order_read: {
    description:
      "查看你的任务单和计划（含来源、下单的 Dot、验收标准、截止时间）。不填编号时列出在办的。你办理的单引用的原单（basedOnWorkOrderId）也能只读查看；带 forwardedReport 时分页读那份转交报告的全文：任务单转交的，workOrderId 填那张单；消息转交的，填消息挂的任务单，没挂单的填空串。",
    parameters: z.object({
      workOrderId: S.optional(),
      forwardedReport: z.object({ agentId: S, turnId: S }).optional().describe("要读全文的转交报告"),
      page: z.number().int().positive().optional(),
    }),
  },
  work_order_update: {
    description:
      "更新任务单：汇报进度（progress）、要求补充信息（status=input_required）、转回进行中（working）、交回结果（completed / partially_completed / failed，带 result）。总 Dot 下发的单：从 submitted 改成 working 就是接受；拒绝用 status=rejected 并写 rejectReason。受阻但不需要对方拍板时写 blockedReason，状态保持 working；需要拍板的转 input_required 并写 decisionsNeeded。投给总 Dot 的待决策问题只带这次调用写的 decisionsNeeded：还没定的问题每次都要重新列全。可选的文字参数写空串等于没写（blockedReason 例外：写空串或 null 都是清掉受阻）。不能取消任务单。",
    parameters: V1.work_order_update.parameters.extend({
      status: z
        .enum(["working", "input_required", "completed", "partially_completed", "failed", "rejected"])
        .optional(),
      rejectReason: S.optional().describe("拒绝的理由，status=rejected 时必填"),
      blockedReason: S.nullable().optional().describe("受阻但不需要拍板的原因；写 null 清掉"),
      decisionsNeeded: decisionsParam.optional(),
      refs: refsParam.optional(),
      forwardReports: forwardReportsParam
        .optional()
        .describe("要求补充信息、受阻、交回结果时，附上 Agent 的原始报告，每次最多 5 份；Agent 必须挂在这张单上"),
    }),
  },
  plan_update: {
    description: `${V1.plan_update.description}总 Dot 下发、你还没接受的任务单不能改计划。`,
    parameters: V1.plan_update.parameters,
  },
  branch_merge: {
    description: `${V1.branch_merge.description}总 Dot 下发、你还没接受的任务单不能合并。`,
    parameters: V1.branch_merge.parameters,
  },
  ask_user,
  dot_send,
  info_search,
  info_read,
  // 里程碑 3（m3-spec 5.2）
  memory_create,
  memory_update,
  memory_delete,
  memory_view,
  memory_search,
  // 里程碑 5（m5-spec 7.3）
  schedule_request,
} as const;

// ---------- 总 Dot（m2-spec 3.2"总 Dot 的工具"） ----------

/** V6：显式电脑任务；V5 及更早会话继续使用已经冻结的 Schema。 */
export const SpecialistDotToolsV6 = {
  ...SpecialistDotToolsV5,
  agent_spawn: {
    description: SpecialistDotToolsV5.agent_spawn.description +
      " target.kind=workspace 用已绑定项目的工作区；target.kind=host 是电脑任务，不需要项目。电脑任务须用户允许且驱动声明支持，默认用只读；不要把缺少工作区解释成电脑任务。",
    parameters: SpecialistDotToolsV5.agent_spawn.parameters.omit({ workspaceId: true }).extend({
      target: AgentTarget.optional(),
      workspaceId: S.min(1).optional().describe("兼容旧调用，与 target 只给一个"),
    }).superRefine(validateAgentTarget),
  },
} as const;

/**
 * 总 Dot 的工具集。它不能派 Agent，也不能给它们发消息，只能只读查看（D-104）。
 * 里程碑 3 在末尾加了五个记忆工具和 dot_memory_index、user_profile_update（m3-spec 5.1、5.4）。
 */
export const ChiefDotToolsV6 = {
  capabilities: {
    description:
      "查询项目列表（被哪些专业 Dot 绑定）、专业 Dot 名册（状态、绑定的项目、会话是不是旧版）、外部智能体的全局名额和在跑的 Agent 数，以及信息搜集的情况（模型、在跑几个、上限、搜索来源、本地模式能读的目录）。",
    parameters: z.object({}),
  },
  agent_list: {
    description: "只读列出所有 Agent 的状态摘要。你不能操作 Agent。",
    parameters: z.object({ dotId: S.optional(), workOrderId: S.optional(), status: S.optional() }),
  },
  work_order_create: {
    description:
      "给一个专业 Dot 下一张任务单，派完就走：立刻返回编号和 submitted 状态，对方接受、拒绝和交回的结果之后作为投递送回。下单有成本：每张任务单都会让专业 Dot 派 Agent，花外部智能体的额度和时间，也花两个 Dot 自己的 token。简单的问题直接回答，不下单；同一件没结束的事不要重复下单，用同一个 dedupeKey。写目标、约束和验收标准，不写实现。返工、改派开新单，用 basedOnWorkOrderId 引用已经结束的原单。",
    parameters: z.object({
      toDotId: S.describe("办理的专业 Dot 编号"),
      title: S.describe("标题，不超过 200 字"),
      description: S.describe("目标、背景和约束，不超过 2 万字"),
      acceptanceCriteria: S.describe("验收标准，必填"),
      decisionsNeeded: decisionsParam.optional(),
      refs: refsParam.optional(),
      deadline: S.optional().describe("可选的截止时间，必须带时区，比如 2026-06-01T18:00:00+08:00。到了只提醒，不作废"),
      dedupeKey: S.optional().describe("语义去重键：同一件没结束的事别下两次"),
      basedOnWorkOrderId: S.optional().describe("返工或改派时引用的原单（必须已经结束）"),
      budgetUsd: budgetUsdParam,
    }),
  },
  work_order_cancel: {
    description: "取消你下发的、还没结束的任务单，当场返回。名下的 Agent 会被停下。",
    parameters: z.object({ workOrderId: S, reason: S.describe("取消的理由，必填") }),
  },
  work_order_list: {
    description: "列出全部任务单的摘要：编号、状态、办理的 Dot、来源、标题、计划进度、截止时间、停滞计数。",
    parameters: z.object({
      dotId: S.optional().describe("办理的专业 Dot"),
      status: WorkOrderStatus.optional(),
      origin: WorkOrderOrigin.optional(),
      issuedByMe: z.boolean().optional().describe("只看你下发的"),
    }),
  },
  work_order_read: {
    description:
      "读一张任务单的全文：描述、验收标准、计划、进度、结果、待决策问题、引用、原样转交的报告清单。带 forwardedReport 时分页读那份报告的全文，每页约 3 万字：任务单转交的，workOrderId 填那张单；消息转交的，填消息挂的任务单，没挂单的填空串。列表用 work_order_list。",
    parameters: z.object({
      workOrderId: S,
      forwardedReport: z.object({ agentId: S, turnId: S }).optional().describe("要读全文的转交报告"),
      page: z.number().int().positive().optional(),
    }),
  },
  dot_list: {
    description:
      "列出每个专业 Dot：编号、名字、职责第一行、状态、项目、在办任务单数（分用户交代的和你下的）、在跑的 Agent 数、会话是不是旧版。",
    parameters: z.object({}),
  },
  dot_status: {
    description: "查看一个专业 Dot 的状态：暂停原因、上下文用量、在办任务单和计划进度、Agent 摘要、待处理请求数、最近一轮的时间。",
    parameters: z.object({ dotId: S }),
  },
  dot_send,
  info_search,
  info_read,
  dot_propose: {
    description:
      "建议用户新建一个专业 Dot，进用户的收件箱，由用户决定建不建、用什么模型。立刻返回请求编号。",
    parameters: z.object({
      name: S,
      charter: S.describe("职责说明"),
      projectIds: z.array(S).optional().describe("要绑定的项目编号（从 capabilities 取）"),
      reason: S.describe("为什么需要它"),
    }),
  },
  ask_user,
  // 里程碑 3（m3-spec 5.2、5.4）
  memory_create,
  memory_update,
  memory_delete,
  memory_view,
  memory_search,
  dot_memory_index: {
    description:
      "只读查看一个专业 Dot 现在的记忆索引（每条一行：编号、类型、标题、描述）。看不到全文；要它记住或改什么，用 dot_send 告诉它。",
    parameters: z.object({ dotId: S.describe("专业 Dot 的编号") }),
  },
  user_profile_update: {
    description:
      "改写用户档案：给出整份新内容，替换旧的。档案写关于用户本人、对所有 Dot 都有用的稳定信息（身份、偏好、通用约定），只写用户自己说过的（source=user）。每次改都会通知用户，用户可以撤销；其他 Dot 会在下一批收到新版。",
    parameters: z.object({
      body: S.max(20_000).describe("整份新档案，Markdown"),
      reason: S.max(200).describe("为什么改，一行，不超过 200 字（用户会在通知里看到）"),
    }),
  },
  // 里程碑 5（m5-spec 7.3）
  schedule_request,
} as const;

const platformReadTools = {
  skill_list: { description: "列出本会话固定版本的 Skill 及适用条件。Skill 是说明，不能授予权限。", parameters: z.object({}) },
  skill_read: { description: "读取本会话固定版本的 Skill 正文或只读资源。", parameters: z.object({ skillId:S, resourceId:S.optional() }) },
  model_candidates: { description: "根据当前真实可用条目、用户偏好与有来源的资料推荐候选。未知价格不是零，指定模型不可用时不能暗自换模型。", parameters: z.object({role:ModelRole,targetKind:z.enum(["workspace","host"]).optional(),runtimeId:S.optional(),model:S.optional(),limit:z.number().int().min(1).max(50).optional()}) },
  workflow_read: { description: "查看协作的授权、阶段、操作和固定版本交接文档。", parameters:z.object({workflowId:S}) },
} as const;
/** V7：平台 Skill 与需用户批准的设计→实现工作流。V1–V6 保持冻结。里程碑 7 起 V7 也冻结（m7-spec 11.1）。 */
export const SpecialistDotToolsV7 = {
  ...SpecialistDotToolsV6,
  ...platformReadTools,
  agent_spawn: {
    ...SpecialistDotToolsV6.agent_spawn,
    parameters: SpecialistDotToolsV5.agent_spawn.parameters.omit({workspaceId:true}).extend({
      target: AgentTarget.optional(), workspaceId:S.min(1).optional().describe("兼容旧调用，与 target 只给一个"),
      workflowId:S.optional(),workflowOperationId:S.optional(),
    }).superRefine(validateAgentTarget),
  },
  agent_send: { ...SpecialistDotToolsV6.agent_send, parameters:SpecialistDotToolsV6.agent_send.parameters.extend({workflowId:S.optional(),workflowOperationId:S.optional()}) },
  workflow_propose: { description:"提议 Claude 只读设计、Codex 实现的项目工作流，列明具体模型、权限、范围与次数。先等用户批准；Dot 不能代批。", parameters:WorkflowProposeInput.omit({dotId:true}) },
  workflow_advance: { description:"在已批准的修订内推进阶段。每次新操作用稳定 operationKey；结果未知不可自动重发。咨询须先等实现写入收尾。", parameters:WorkflowAdvanceInput.omit({dotId:true}) },
  workflow_cancel: { description:"取消协作并停止其活动 Agent。", parameters:WorkflowCancelInput.omit({dotId:true}) },
} as const;
export const ChiefDotToolsV7 = {...ChiefDotToolsV6, ...platformReadTools} as const;

/**
 * V8（m7-spec 11.1，D-353）：只有 agent_spawn 的 target 换成 AgentTargetV8，host 目标可以带 machineId，在那台服务器上派电脑任务。
 * V1–V7 冻结；老会话还是开会话时存下的 V7，看不到 machineId。总 Dot 的工具和 V7 一样。
 */
export const SpecialistDotTools = {
  ...SpecialistDotToolsV7,
  agent_spawn: {
    description:
      SpecialistDotToolsV7.agent_spawn.description +
      " 电脑任务可以用 target.machineId 指定一台服务器（只能是用户允许你用的机器，见 capabilities），不给就在用户这台电脑上。",
    parameters: SpecialistDotToolsV5.agent_spawn.parameters.omit({ workspaceId: true }).extend({
      target: AgentTargetV8.optional(),
      workspaceId: S.min(1).optional().describe("兼容旧调用，与 target 只给一个"),
      workflowId: S.optional(),
      workflowOperationId: S.optional(),
    }).superRefine(validateAgentTarget),
  },
} as const;
export const ChiefDotTools = { ...ChiefDotToolsV7 } as const;

/** 按身份取工具表。 */
export const DOT_TOOLS = { chief: ChiefDotTools, specialist: SpecialistDotTools } as const;
type DotToolTable = typeof DOT_TOOLS;

/** 某个身份的工具名。不给身份时是两种身份的并集。 */
export type DotToolName<R extends DotRole = DotRole> = R extends DotRole ? keyof DotToolTable[R] & string : never;
type ToolParamsOf<T, N> = N extends keyof T
  ? T[N] extends { parameters: infer P extends z.ZodType }
    ? z.infer<P>
    : never
  : never;
/** 某个身份下某个工具解析后的参数。 */
export type DotToolParams<R extends DotRole, N extends DotToolName<R>> = R extends DotRole
  ? ToolParamsOf<DotToolTable[R], N>
  : never;
/** 里程碑 1 的工具名（toolsetVersion 1）。 */
export type DotToolNameV1 = keyof typeof SpecialistDotToolsV1;

/** 这个身份有没有这个工具。 */
export function isDotToolOf<R extends DotRole>(role: R, name: string): name is DotToolName<R> {
  return Object.hasOwn(DOT_TOOLS[role], name);
}

export interface DotToolJsonSchema<N extends string = string> {
  name: N;
  description: string;
  parameters: unknown;
}

function jsonSchemasOf<T extends Record<string, { description: string; parameters: z.ZodType }>>(
  table: T,
): DotToolJsonSchema<keyof T & string>[] {
  return (Object.keys(table) as (keyof T & string)[]).map((name) => ({
    name,
    description: table[name]!.description,
    parameters: z.toJSONSchema(table[name]!.parameters, { target: "draft-7" }),
  }));
}

/** 生成 pi 工具要的 JSON Schema：按身份（toolsetVersion 2，m2-spec 3.6）。 */
export function dotToolJsonSchemas<R extends DotRole>(role: R): DotToolJsonSchema<DotToolName<R>>[] {
  return jsonSchemasOf(DOT_TOOLS[role]) as DotToolJsonSchema<DotToolName<R>>[];
}

/** 里程碑 1 的工具集（toolsetVersion 1），和 M1 的 dotToolJsonSchemas() 逐字节相同。 */
export function dotToolJsonSchemasV1(): DotToolJsonSchema<DotToolNameV1>[] {
  return jsonSchemasOf(SpecialistDotToolsV1);
}

/** V6 Schema 原样冻结，供旧会话恢复与兼容性核对。 */
export function dotToolJsonSchemasV6(role:DotRole):DotToolJsonSchema[] { return role === "chief" ? jsonSchemasOf(ChiefDotToolsV6) : jsonSchemasOf(SpecialistDotToolsV6); }

/** V7 Schema 原样冻结（m7-spec 11.1），供旧会话恢复与兼容性核对。 */
export function dotToolJsonSchemasV7(role: DotRole): DotToolJsonSchema[] {
  return role === "chief" ? jsonSchemasOf(ChiefDotToolsV7) : jsonSchemasOf(SpecialistDotToolsV7);
}
