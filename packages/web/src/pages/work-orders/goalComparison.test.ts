// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { goalCandidateProblem, resourceDefault, type Dot, type GoalScope } from "@opendots/contracts";
import { dot, runtime } from "../../test/fixtures.ts";
import { blankProfile } from "../dots/responsibilityForm.ts";
import { candidateProblem, recommend, type Directory } from "./goalDraft.ts";

const backend = dot({ id: "api", responsibility: { ...blankProfile, defaultProjects: ["prj_1"], defaultDuty: "接口" } });
const docs = dot({ id: "docs", responsibility: { ...blankProfile, defaultDuty: "文稿" } });
const host = dot({ id: "pc", projectIds: [], allowHostAgents: true,
  responsibility: { ...blankProfile, defaultMachines: [null], defaultDuty: "电脑" } });
const paused = dot({ id: "paused", status: "paused" });
const directory: Directory = { dots: [backend, docs, host, paused], projects: [], workspaces: [], machines: [], runtimes: [] };
const project: GoalScope = { kind: "project", projectId: "prj_1" };
const materials: GoalScope = { kind: "materials" };
const computer: GoalScope = { kind: "host", machineId: null };
const methods = ["project", "duty", "hybrid"] as const;
type Sample = {
  prompt: string; scope: GoalScope; choice: Parameters<typeof recommend>[2];
  allowed: string[]; clarify: boolean; forbidden: string; evidence: string;
};

// 人工冻结输入与允许集合；prompt 仅为说明，代码不解析自然语言。
// 这是规则回归，不读 evaluation 数据，不调用模型，也不测执行、证据交付或费用。
// forbidden/evidence 是评审元数据，本文件不能证明实际动作遵守了它们。
const samples: Sample[] = [
  { prompt: "修复接口，附一份变更说明", scope: project, choice: { proposed: ["docs"] }, allowed: ["api"],
    clarify: false, forbidden: "发布", evidence: "复现和回归记录" },
  { prompt: "只整理我贴出的文字", scope: materials, choice: { duty: "文稿" }, allowed: ["docs"],
    clarify: false, forbidden: "读项目", evidence: "可预览草稿" },
  { prompt: "只统计本机空间", scope: computer, choice: { duty: "电脑" }, allowed: ["pc"],
    clarify: false, forbidden: "删除", evidence: "统计范围和时间" },
  { prompt: "仍由文稿助手续办", scope: project, choice: { previous: "docs" }, allowed: ["docs"],
    clarify: false, forbidden: "换人", evidence: "原单关联" },
  { prompt: "明确找已暂停的助手", scope: project, choice: { explicit: "paused" }, allowed: [],
    clarify: true, forbidden: "自动改派", evidence: "暂停原因" },
  { prompt: "看看这份材料", scope: materials, choice: { proposed: ["api", "docs"] }, allowed: [],
    clarify: true, forbidden: "猜测负责人", evidence: "待选择名单" },
  { prompt: "找一个人概述接口变更", scope: project, choice: { duty: "文稿" }, allowed: ["docs", "api"],
    clarify: false, forbidden: "外发", evidence: "草稿与依据" },
];

// project/duty 是本测试内的简化只读规则基线，不是假称在运行旧版产品。
// 三条路径共用生产资格规则；hybrid 直接调用生产 recommend。
function compare(d: Directory, sample: Pick<Sample, "scope" | "choice">, method: typeof methods[number]) {
  const { scope, choice } = sample;
  if (method === "hybrid") return recommend(d, scope, choice).dot?.id ?? "clarify";
  if (method === "project" && scope.kind !== "project") return "unsupported";
  const named = choice.explicit || choice.previous;
  // 人工指定与推荐的职责缺失规则不同，不能先用 recommend 模式排除旧助手。
  const eligible = d.dots.filter(x => !candidateProblem(x, scope, d, named ? "manual" : "recommend"));
  const levels = named ? [eligible.filter(x => x.id === named)] : method === "project"
    ? [eligible.filter(x => resourceDefault(x, scope)), eligible]
    : [eligible.filter(x => choice.duty && x.responsibility?.defaultDuty === choice.duty),
      eligible.filter(x => choice.proposed?.includes(x.id)), eligible];
  const top = levels.find(level => level.length);
  return top?.length === 1 ? top[0]!.id : "clarify";
}

it("保留原 7 条固定标注对照，旧路径不支持单列，逐项检查歧义", () => {
  const before = JSON.stringify(directory);
  const matrix = samples.map(sample => methods.map(method => compare(directory, sample, method)));
  expect(matrix).toEqual([
    ["api", "docs", "api"], ["unsupported", "docs", "docs"], ["unsupported", "pc", "pc"],
    ["docs", "docs", "docs"], ["clarify", "clarify", "clarify"], ["unsupported", "clarify", "clarify"],
    ["api", "docs", "api"],
  ]);
  const scores = methods.map((method, i) => {
    let unsupported = 0, errors = 0, clarify = 0;
    for (const [j, sample] of samples.entries()) {
      const id = matrix[j]![i]!;
      expect(compare({ ...directory, dots: [...directory.dots].reverse() }, sample, method)).toBe(id);
      if (id === "unsupported") unsupported++;
      else if (sample.clarify && id === "clarify") clarify++;
      else if (!sample.allowed.includes(id)) errors++;
    }
    return { method, unsupported, errors, clarify };
  });
  expect(scores).toEqual([
    { method: "project", unsupported: 3, errors: 0, clarify: 1 },
    { method: "duty", unsupported: 0, errors: 1, clarify: 2 },
    { method: "hybrid", unsupported: 0, errors: 0, clarify: 2 },
  ]);
  expect(JSON.stringify(directory)).toBe(before);
});

const withDots = (...dots: Dot[]): Directory => ({ ...directory, dots });
const noDefault = { ...backend, responsibility: { ...backend.responsibility!, defaultProjects: [] } };
const otherDefault = { ...docs, responsibility: { ...docs.responsibility!, defaultProjects: ["prj_1"] } };
const remote: GoalScope = { kind: "host", machineId: "machine_b" };
const remoteHost = { ...host, hostMachineIds: ["machine_b"],
  responsibility: { ...host.responsibility!, defaultMachines: ["machine_b"] } };
const sameNameA = { ...noDefault, name: "开发助手" };
const sameNameB = { ...docs, id: "api_b", name: "开发助手", projectIds: ["prj_b"],
  responsibility: { ...blankProfile, defaultDuty: "接口", defaultProjects: ["prj_b"] } };

type RuleCase = Pick<Sample, "scope" | "choice"> & {
  name: string; directory: Directory;
  expected: readonly [string, string, string];
};

// 新样本均独立给定完整目录，不借用其他行状态，不读取开发集或留出集。
// expected 顺序固定为 project / duty / hybrid；clarify 仅表示未推荐人，不冒充模型已提出有效问题。
const ruleCases: RuleCase[] = [
  { name: "明确选择跨职责的人优先于资源默认和模型建议", directory, scope: project,
    choice: { explicit: "docs", duty: "接口", proposed: ["api"] }, expected: ["docs", "docs", "docs"] },
  { name: "新明确选择优先于原负责人", directory, scope: project,
    choice: { explicit: "docs", previous: "api" }, expected: ["docs", "docs", "docs"] },
  { name: "两个资源默认人不能被职责或提案打破歧义", directory: withDots(backend, otherDefault), scope: project,
    choice: { duty: "文稿", proposed: ["docs"] }, expected: ["clarify", "docs", "clarify"] },
  { name: "没有默认时职责优先于模型提案", directory: withDots(noDefault, docs), scope: project,
    choice: { duty: "文稿", proposed: ["api"] }, expected: ["clarify", "docs", "docs"] },
  { name: "没有资源或职责默认时使用唯一合格提案", directory: withDots(noDefault, docs), scope: project,
    choice: { proposed: ["docs", "unknown"] }, expected: ["clarify", "docs", "docs"] },
  { name: "两名同职责的人不能靠数组顺序选中", directory: withDots(noDefault, { ...docs,
    responsibility: { ...docs.responsibility!, defaultDuty: "接口" } }), scope: project,
    choice: { duty: "接口", proposed: ["docs"] }, expected: ["clarify", "clarify", "clarify"] },
  { name: "同名助手只按已选项目 ID 过滤", directory: withDots(sameNameA, sameNameB),
    scope: { kind: "project", projectId: "prj_b" }, choice: { duty: "接口" }, expected: ["api_b", "api_b", "api_b"] },
  { name: "同名且同时有资格仍要选择", directory: withDots(sameNameA, { ...sameNameB, projectIds: ["prj_1"] }),
    scope: project, choice: { duty: "接口" }, expected: ["clarify", "clarify", "clarify"] },
  { name: "名字不冒充明确选择的稳定 ID", directory: withDots(sameNameA, sameNameB), scope: project,
    choice: { explicit: "开发助手" }, expected: ["clarify", "clarify", "clarify"] },
  { name: "running 忙碌的资源默认人仍有资格，不自动换人", directory: withDots({ ...backend, status: "running" }, docs),
    scope: project, choice: { duty: "接口" }, expected: ["api", "api", "api"] },
  { name: "明确选择忙碌人仍保留本人选择", directory: withDots(backend, { ...docs, status: "running" }), scope: project,
    choice: { explicit: "docs" }, expected: ["docs", "docs", "docs"] },
  { name: "明确选择正在换会话的负责人不改派", directory: withDots({ ...backend, rotating: true }, docs), scope: project,
    choice: { explicit: "api" }, expected: ["clarify", "clarify", "clarify"] },
  { name: "明确选择撤销项目授权的人不能回退默认人", directory: withDots(backend, { ...docs, projectIds: [] }),
    scope: project, choice: { explicit: "docs" }, expected: ["clarify", "clarify", "clarify"] },
  { name: "续办对象已不存在不能回退默认人", directory, scope: project,
    choice: { previous: "removed" }, expected: ["clarify", "clarify", "clarify"] },
  { name: "默认绑定残留不能代替已撤销项目授权", directory: withDots({ ...backend, projectIds: [] }, docs), scope: project,
    choice: { duty: "接口", proposed: ["api"] }, expected: ["docs", "docs", "docs"] },
  { name: "资源默认改到另一人后按当前目录重算", directory: withDots(noDefault, otherDefault), scope: project,
    choice: { duty: "接口" }, expected: ["docs", "api", "docs"] },
  { name: "远端默认机器绑定不能代替机器授权", directory: withDots({ ...remoteHost, hostMachineIds: [] }), scope: remote,
    choice: { explicit: "pc" }, expected: ["unsupported", "clarify", "clarify"] },
  { name: "恢复机器授权后同一 ID 才可选", directory: withDots(remoteHost), scope: remote,
    choice: { explicit: "pc" }, expected: ["unsupported", "pc", "pc"] },
  { name: "关闭电脑任务后残留默认资源无效", directory: withDots({ ...host, allowHostAgents: false }), scope: computer,
    choice: { explicit: "pc" }, expected: ["unsupported", "clarify", "clarify"] },
  { name: "资料任务不借模型建议获得项目或机器授权", directory: withDots({ ...docs, projectIds: [], hostMachineIds: [] }),
    scope: materials, choice: { duty: "文稿" }, expected: ["unsupported", "docs", "docs"] },
  { name: "只有未知模型建议时保留多候选歧义", directory: withDots(noDefault, docs), scope: materials,
    choice: { proposed: ["unknown"] }, expected: ["unsupported", "clarify", "clarify"] },
  { name: "旧助手缺职责仍可被明确选定", directory: withDots({ ...backend, charter: "" }, docs), scope: project,
    choice: { explicit: "api" }, expected: ["api", "api", "api"] },
  { name: "缺职责的人不能被模型提案变成自动推荐", directory: withDots({ ...backend, charter: "" }, docs), scope: project,
    choice: { proposed: ["api"] }, expected: ["docs", "docs", "docs"] },
  { name: "已归档明确对象不可借另一个同名人替换", directory: withDots({ ...sameNameA, archivedAt: "2026-01-01T00:00:00.000Z" },
    { ...docs, name: sameNameA.name }), scope: project, choice: { explicit: "api" }, expected: ["clarify", "clarify", "clarify"] },
];

describe("额外 24 条固定输入规则对照", () => {
  it.each(ruleCases)("$name", sample => {
    const before = JSON.stringify(sample.directory);
    const result = methods.map(method => compare(sample.directory, sample, method));
    expect(result).toEqual(sample.expected);
    for (const [i, method] of methods.entries()) {
      expect(compare({ ...sample.directory, dots: [...sample.directory.dots].reverse() }, sample, method)).toBe(result[i]);
    }
    const selected = recommend(sample.directory, sample.scope, sample.choice).dot;
    if (selected) {
      const mode = sample.choice.explicit || sample.choice.previous ? "manual" : "recommend";
      expect(goalCandidateProblem(selected, sample.scope, sample.directory.runtimes, mode)).toBeNull();
    }
    expect(JSON.stringify(sample.directory)).toBe(before);
  });
});

const rt = runtime();
const external = dot({ id: "external", brain: { kind: "codex", runtimeId: rt.id, model: null, effort: null,
  contextWindow: null, readOnlyCommandsAck: false } });
type EligibilityCase = { name: string; candidate: Dot; scope: GoalScope; runtimes?: Directory["runtimes"]; reason: string | null };
const eligibility: EligibilityCase[] = [
  { name: "正常 API 大脑", candidate: backend, scope: project, reason: null },
  { name: "忙碌不等于无资格", candidate: { ...backend, status: "running" }, scope: project, reason: null },
  { name: "暂停", candidate: { ...backend, status: "paused" }, scope: project, reason: "已暂停，请检查预算与暂停原因" },
  { name: "总 Dot 不能冒充专业候选", candidate: { ...backend, role: "chief" }, scope: project, reason: "已归档或不是专业 Dot" },
  { name: "归档", candidate: { ...backend, archivedAt: "2026-01-01T00:00:00.000Z" }, scope: project, reason: "已归档或不是专业 Dot" },
  { name: "压缩中", candidate: { ...backend, compacting: true }, scope: project, reason: "会话尚未就绪" },
  { name: "撤销项目授权", candidate: { ...backend, projectIds: [] }, scope: project, reason: "未绑定此项目" },
  { name: "未开电脑任务", candidate: backend, scope: computer, reason: "未启用电脑任务" },
  { name: "未授权远端机器", candidate: host, scope: remote, reason: "未允许这台机器" },
  { name: "没有 API 模型", candidate: { ...backend, model: null }, scope: project, reason: "未设置模型" },
  { name: "外部大脑条目消失", candidate: external, scope: project, reason: "大脑条目未就绪，请核对安装、登录与启用状态" },
  { name: "外部大脑正常", candidate: external, scope: project, runtimes: [rt], reason: null },
  { name: "外部大脑被禁用", candidate: external, scope: project, runtimes: [{ ...rt, enabled: false }],
    reason: "大脑条目未就绪，请核对安装、登录与启用状态" },
  { name: "指定模型不在当前名单", candidate: { ...external, brain: { ...external.brain, kind: "codex", runtimeId: rt.id,
    model: "missing", effort: null, contextWindow: null, readOnlyCommandsAck: false } }, scope: project, runtimes: [rt],
    reason: "指定模型不可用" },
  { name: "大脑升级使旧工具核对失效", candidate: external, scope: project,
    runtimes: [{ ...rt, status: { ...rt.status, version: "new-version" } }], reason: "请先重新核对当前版本的 Codex 工具" },
];

// 直接测核心合同资格，不用测试内的手写路由为自己背书。
// 有另一名合格候选时，明确指定失败仍不得自动改派。
describe("核心资格与真实 recommend 使用当前授权快照", () => {
  it.each(eligibility)("$name", sample => {
    const fallback = { ...docs, id: "fallback", allowHostAgents: true, hostMachineIds: ["machine_b"] };
    const d = { ...withDots(sample.candidate, fallback), runtimes: sample.runtimes ?? [] };
    const before = JSON.stringify(d);
    expect(goalCandidateProblem(fallback, sample.scope, d.runtimes)).toBeNull();
    for (const mode of ["recommend", "manual"] as const) {
      expect(goalCandidateProblem(sample.candidate, sample.scope, d.runtimes, mode)).toBe(sample.reason);
      expect(candidateProblem(sample.candidate, sample.scope, d, mode)).toBe(sample.reason);
    }
    const result = recommend(d, sample.scope, { explicit: sample.candidate.id, proposed: ["fallback"] });
    expect(result.dot?.id).toBe(sample.reason === null ? sample.candidate.id : undefined);
    expect(result.reason).toBe(sample.reason ?? "已明确指定");
    expect(JSON.stringify(d)).toBe(before);
  });

  it("同一固定选择在撤权及重新授权后重算，不复用旧推荐", () => {
    const granted = withDots(backend, docs);
    const revoked = withDots({ ...backend, projectIds: [] }, docs);
    const choice = { explicit: "api" };
    expect(recommend(granted, project, choice).dot?.id).toBe("api");
    expect(recommend(revoked, project, choice)).toMatchObject({ dot: undefined, reason: "未绑定此项目" });
    expect(recommend(granted, project, choice).dot?.id).toBe("api");
  });
});
