// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 表单的数据：新建时拼 dot.create 的请求体，修改时只带改过的字段（dot.update）。纯函数，便于测试。
import type { AgentPreset, Dot } from "@opendots/contracts";
import type { InputOf } from "../../api/commands.ts";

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
};

export function formFromDot(dot: Dot): DotFormState {
  return {
    name: dot.name,
    charter: dot.charter,
    provider: dot.model.provider,
    modelId: dot.model.modelId,
    reasoning: dot.model.reasoning ?? "",
    baseUrl: dot.model.baseUrl ?? "",
    apiKeySecret: dot.model.apiKeySecret ?? "",
    contextWindow: dot.model.contextWindow,
    projectIds: [...dot.projectIds],
    permissionCeiling: dot.permissionCeiling,
    orchestrationGuide: dot.orchestrationGuide ?? "",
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

/** 表单里还缺什么；空数组表示可以提交。 */
export function dotFormProblems(f: DotFormState): string[] {
  const out: string[] = [];
  if (!f.name.trim()) out.push("请填写名字");
  if (!f.provider.trim()) out.push("请填写模型供应商");
  if (!f.modelId.trim()) out.push("请填写模型编号");
  return out;
}

export function dotCreateBody(f: DotFormState): InputOf<"dot.create"> {
  return {
    name: f.name.trim(),
    charter: f.charter,
    model: modelOf(f),
    projectIds: f.projectIds,
    permissionCeiling: f.permissionCeiling,
    orchestrationGuide: orNull(f.orchestrationGuide),
  };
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
    m.provider !== old.provider ||
    m.modelId !== old.modelId ||
    m.reasoning !== old.reasoning ||
    m.baseUrl !== old.baseUrl ||
    m.apiKeySecret !== old.apiKeySecret ||
    m.contextWindow !== old.contextWindow
  ) {
    body.model = m;
  }
  if (!sameList(f.projectIds, dot.projectIds)) body.projectIds = f.projectIds;
  if (f.permissionCeiling !== dot.permissionCeiling) body.permissionCeiling = f.permissionCeiling;
  const guide = orNull(f.orchestrationGuide);
  if (guide !== dot.orchestrationGuide) body.orchestrationGuide = guide;
  return Object.keys(body).length ? body : null;
}
