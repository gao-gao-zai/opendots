// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 表单的数据：新建时拼 dot.create 的请求体，修改时只带改过的字段（dot.update）。纯函数，便于测试。
// 里程碑 2：身份（总 Dot / 专业 Dot，建好后不能改）、巡检间隔、照总 Dot 的建议创建（proposalRequestId，m2-spec 3.2）。
import type { AgentPreset, Dot, DotRole } from "@opendots/contracts";
import type { InputOf } from "../../api/commands.ts";
import type { DotProposal } from "../../lib/requests.ts";
import { dotNameProblem } from "../../lib/dotName.ts";
import { patrolIntervalCheck } from "../../lib/patrol.ts";

export interface DotFormState {
  name: string;
  charter: string;
  provider: string;
  modelId: string;
  reasoning: string;
  baseUrl: string;
  apiKeySecret: string;
  contextWindow: number | null;
  projectIds: string[];
  permissionCeiling: AgentPreset;
  orchestrationGuide: string;
  /** 总 Dot 只能有一个，不绑项目、不派 Agent（m2-spec 2.4）。 */
  role: DotRole;
  /** 巡检间隔（分钟），null 用设置里的默认值；只有专业 Dot 巡检（5.2）。 */
  patrolIntervalMin: number | null;
  /** 照这条 dot_proposal 请求建的。 */
  proposalRequestId: string | null;
}

export const EMPTY_DOT_FORM: DotFormState = {
  name: "",
  charter: "",
  provider: "anthropic",
  modelId: "",
  reasoning: "",
  baseUrl: "",
  apiKeySecret: "",
  contextWindow: null,
  projectIds: [],
  permissionCeiling: "workspace_write",
  orchestrationGuide: "",
  role: "specialist",
  patrolIntervalMin: null,
  proposalRequestId: null,
};

/** 新建总 Dot 的空表单。总 Dot 的权限上限恒为 read_only（m2-spec 2.2）。 */
export const EMPTY_CHIEF_FORM: DotFormState = { ...EMPTY_DOT_FORM, name: "总 Dot", role: "chief", permissionCeiling: "read_only" };

/** 照总 Dot 的建议预填：名字、职责、项目来自建议，模型和密钥由你选。 */
export function formFromProposal(p: DotProposal, requestId: string, base: DotFormState = EMPTY_DOT_FORM): DotFormState {
  return { ...base, name: p.name, charter: p.charter, projectIds: [...p.projectIds], role: "specialist", proposalRequestId: requestId };
}

export function formFromDot(dot: Dot): DotFormState {
  // 外部大脑的 Dot 没有 API 模型（m5-spec 2.1）：模型几项留空，大脑的表单归 F 块。
  const model = dot.model;
  return {
    name: dot.name,
    charter: dot.charter,
    provider: model?.provider ?? EMPTY_DOT_FORM.provider,
    modelId: model?.modelId ?? "",
    reasoning: model?.reasoning ?? "",
    baseUrl: model?.baseUrl ?? "",
    apiKeySecret: model?.apiKeySecret ?? "",
    contextWindow: model?.contextWindow ?? null,
    projectIds: [...dot.projectIds],
    permissionCeiling: dot.permissionCeiling,
    orchestrationGuide: dot.orchestrationGuide ?? "",
    role: dot.role ?? "specialist",
    patrolIntervalMin: dot.patrolIntervalMin ?? null,
    proposalRequestId: null,
  };
}

const orNull = (s: string): string | null => (s.trim() ? s.trim() : null);

function modelOf(f: DotFormState) {
  return {
    provider: f.provider.trim(),
    modelId: f.modelId.trim(),
    reasoning: orNull(f.reasoning),
    baseUrl: orNull(f.baseUrl),
    apiKeySecret: orNull(f.apiKeySecret),
    contextWindow: f.contextWindow && f.contextWindow > 0 ? Math.round(f.contextWindow) : null,
  };
}

/** 表单里没填好的一处：field 是哪个字段（新建页把说明标在它下面），null 表示不归哪个字段。 */
export interface DotFormIssue {
  field: "name" | "provider" | "modelId" | "contextWindow" | "patrolIntervalMin" | null;
  text: string;
}

/**
 * 表单里还缺什么，按字段；空数组表示可以提交。defaultPatrolMin 是设置里的默认巡检间隔。核对的范围和服务端一样（core 的 dot.create、dot.update）：
 * - 名字照 checkDotName 核对（lib/dotName.ts）；修改时名字没改（original 的名字原样写回）不核对，
 *   里程碑 1 留下的名字可能不合现在的规则，不能因此改不了别的设置；
 * - 上下文窗口要是正数（数字框原来是 type=number、min=1，由浏览器挡；现在由这里挡）；
 * - 只有专业 Dot 巡检（m2-spec 5.2）：间隔（自己的，或者默认的）和模型的缓存有效期不合时服务端会拒绝。
 *   新建时都核对；修改时只在这次改了模型或巡检间隔时核对（服务端也只在这两项出现在请求里时核对）。
 */
export function dotFormIssues(f: DotFormState, defaultPatrolMin = 15, original?: Dot): DotFormIssue[] {
  const out: DotFormIssue[] = [];
  if (!original || f.name.trim() !== original.name) {
    const nameProblem = dotNameProblem(f.name);
    if (nameProblem) out.push({ field: "name", text: nameProblem });
  }
  if (!f.provider.trim()) out.push({ field: "provider", text: "请填写模型供应商" });
  if (!f.modelId.trim()) out.push({ field: "modelId", text: "请填写模型编号" });
  if (f.contextWindow !== null && !(f.contextWindow >= 1)) out.push({ field: "contextWindow", text: "上下文窗口要是正数，为空用模型目录里的值" });
  const body = original ? dotUpdateBody(original, f) : null;
  const patrolTouched = !original || (body !== null && (body.model !== undefined || body.patrolIntervalMin !== undefined));
  if (f.role === "specialist" && f.provider.trim() && patrolTouched) {
    const c = patrolIntervalCheck(f.patrolIntervalMin, defaultPatrolMin, { provider: f.provider.trim() });
    if (c?.level === "error") out.push({ field: "patrolIntervalMin", text: c.text });
  }
  return out;
}

/** 表单里还缺什么（dotFormIssues 的说明）；空数组表示可以提交。 */
export function dotFormProblems(f: DotFormState, defaultPatrolMin = 15, original?: Dot): string[] {
  return dotFormIssues(f, defaultPatrolMin, original).map((x) => x.text);
}

/**
 * 带默认值的新字段只在和默认值不同时才带上（M1 的请求体不变）。
 * 总 Dot 不绑项目、不设巡检间隔，权限上限恒为 read_only（m2-spec 2.2、2.4：带别的值服务端会拒绝）。
 */
export function dotCreateBody(f: DotFormState): InputOf<"dot.create"> {
  const chief = f.role === "chief";
  const body: InputOf<"dot.create"> = {
    name: f.name.trim(),
    charter: f.charter,
    model: modelOf(f),
    projectIds: chief ? [] : f.projectIds,
    permissionCeiling: chief ? "read_only" : f.permissionCeiling,
    orchestrationGuide: orNull(f.orchestrationGuide),
  };
  if (chief) body.role = "chief";
  if (!chief && f.patrolIntervalMin !== null) body.patrolIntervalMin = f.patrolIntervalMin;
  if (f.proposalRequestId) body.proposalRequestId = f.proposalRequestId;
  return body;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((x) => s.has(x));
}

/** 只带改过的字段；模型配置改了任何一项就整个带上。没有改动时返回 null。 */
export function dotUpdateBody(dot: Dot, f: DotFormState): Omit<InputOf<"dot.update">, "dotId"> | null {
  const body: Omit<InputOf<"dot.update">, "dotId"> = {};
  if (f.name.trim() !== dot.name) body.name = f.name.trim();
  if (f.charter !== dot.charter) body.charter = f.charter;
  const m = modelOf(f);
  const old = dot.model;
  if (
    old === null ||
    m.provider !== old.provider ||
    m.modelId !== old.modelId ||
    m.reasoning !== old.reasoning ||
    m.baseUrl !== old.baseUrl ||
    m.apiKeySecret !== old.apiKeySecret ||
    m.contextWindow !== old.contextWindow
  ) {
    body.model = m;
  }
  // 总 Dot 改不了身份、项目和权限上限（m2-spec 3.2），这几项不带。
  const chief = dot.role === "chief";
  if (!chief && !sameList(f.projectIds, dot.projectIds)) body.projectIds = f.projectIds;
  if (!chief && f.permissionCeiling !== dot.permissionCeiling) body.permissionCeiling = f.permissionCeiling;
  const guide = orNull(f.orchestrationGuide);
  if (guide !== dot.orchestrationGuide) body.orchestrationGuide = guide;
  if (!chief && f.patrolIntervalMin !== (dot.patrolIntervalMin ?? null)) body.patrolIntervalMin = f.patrolIntervalMin;
  return Object.keys(body).length ? body : null;
}
