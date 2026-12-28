// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { CommandBody, ObjectEdit, objectTextIsSafe, patrolIntervalProblem, type ObjectValue } from "@opendots/contracts";
import { allRuntimes } from "@opendots/core";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import type { ReadStore } from "../types.ts";

export interface ObjectEditPreview {
  label: string;
  targetLabel: string;
  impact: string;
  before: ObjectValue;
  /** Server-internal only. Never return this command or an entire object to an Agent or the browser. */
  body: CommandBody;
  version: string;
}

const unavailable = (): never => { throw new HttpError("conflict", "对象不存在、不可编辑或配置已变化，请重新核对。"); };
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
}

/** Event streams for runtimes/machines/catalogs are shared, and schedules use their Dot's stream.
 * Match the snapshot's id, not stream_id. Include configuration commands to detect ABA, while
 * periodic status probes, turn updates and schedule firings do not invalidate unrelated leaves. */
function revision(db: Db, target: string, types: readonly string[], commands: readonly string[]): number {
  const marks = (values: readonly string[]) => values.map(() => "?").join(",");
  return Number(db.get<{ v: number }>(
    `SELECT coalesce(max(e.sequence),0) v FROM events e JOIN command_receipts r ON r.command_id=e.command_id
     WHERE e.event_type IN (${marks(types)}) AND r.command_type IN (${marks(commands)})
       AND json_extract(e.payload_json,'$.id')=?`, ...types, ...commands, target)?.v ?? 0);
}

/** Pure preview. The caller must authenticate the local owner and obtain a fresh per-item approval.
 * Re-run inside submitGuarded and compare version + before + body digest before committing. */
export function previewObjectEdit(db: Db, store: ReadStore, input: ObjectEdit): ObjectEditPreview {
  const parsed = ObjectEdit.safeParse(input);
  if (!parsed.success) return unavailable();
  const edit = parsed.data;
  const { field, target, value } = edit;
  let label: string, targetLabel: string, impact: string, before: ObjectValue, body: CommandBody;
  let config: unknown, dependencies: unknown = null, rev: number;
  const settingsVersion = () => Number(db.get<{ v: number }>(
    "SELECT coalesce(max(sequence),0) v FROM events WHERE event_type='settings.updated'")?.v ?? 0);
  const command = (type: string, payload: unknown) => {
    const result = CommandBody.safeParse({ type, payload });
    return result.success ? result.data : unavailable();
  };

  if (field.startsWith("dot.")) {
    const dot = store.get("dots", target);
    if (!dot || dot.archivedAt || dot.rotating || dot.compacting) return unavailable();
    targetLabel = dot.name;
    config = { name: dot.name, charter: dot.charter, orchestrationGuide: dot.orchestrationGuide,
      brain: dot.brain, model: dot.model, patrolIntervalMin: dot.patrolIntervalMin, budget: dot.budget,
      responsibility: dot.responsibility, workflowPolicy: dot.workflowPolicy, skillIds: dot.skillIds,
      projectIds: dot.projectIds, permissionCeiling: dot.permissionCeiling, allowHostAgents: dot.allowHostAgents,
      hostMachineIds: dot.hostMachineIds, contextGeneration: dot.contextGeneration, role: dot.role };
    dependencies = { settingsVersion: settingsVersion(), interval: store.settings().patrol.intervalMin };
    rev = revision(db, target, ["dot.created", "dot.updated"], ["dot.create", "dot.update", "dot.archive"]);
    const patch: Record<string, unknown> = { dotId: target };
    impact = "保存 Dot 配置；不会据此宣称现有会话已采用新值。";
    switch (field) {
      case "dot.name": before = dot.name; patch.name = value; label = "Dot 名字"; impact = "更新显示名字并向其他 Dot 投递名册通知。"; break;
      case "dot.charter": before = dot.charter; patch.charter = value; label = "Dot 职责说明";
        impact = "职责影响后续行为；变更会撤销受管会话授权、停止受影响执行，相关交付可能需要修订和重新验收。"; break;
      case "dot.orchestrationGuide": before = dot.orchestrationGuide; patch.orchestrationGuide = value; label = "Dot 编排说明";
        impact = "修改后续编排提示；不代表已有会话中的提示已替换。"; break;
      case "dot.workflowPolicy": before = dot.workflowPolicy; patch.workflowPolicy = value; label = "Dot 工作流策略";
        impact = "改变后续派活是否先询问设计与实现工作流；已存在的工作流不在此修改。"; break;
      case "dot.patrolIntervalMin": {
        if (dot.role !== "specialist" || dot.brain.kind !== "api" || !dot.model) return unavailable();
        if (patrolIntervalProblem(value === null ? store.settings().patrol.intervalMin : value as number, dot.model)) return unavailable();
        before = dot.patrolIntervalMin; patch.patrolIntervalMin = value; label = "Dot 巡检间隔";
        impact = "仅改所选 API 专业 Dot；null 恢复继承全局值。保存与实际巡检采用需分别核对。"; break;
      }
      case "dot.model.modelId": case "dot.model.reasoning": case "dot.model.contextWindow": {
        if (dot.brain.kind !== "api" || !dot.model) return unavailable();
        const key = field.slice("dot.model.".length) as "modelId" | "reasoning" | "contextWindow";
        before = dot.model[key]; const model = { ...dot.model, [key]: value };
        if (dot.role === "specialist" && patrolIntervalProblem(dot.patrolIntervalMin ?? store.settings().patrol.intervalMin, model)) return unavailable();
        patch.model = model; label = "Dot API 模型 · " + key;
        impact = "沿用现有供应商、接口和密钥引用；修改模型会撤销受管授权并停止受影响执行，可能需要重新接单和验收。"; break;
      }
      case "dot.budget.daily": case "dot.budget.monthly": {
        const key = field === "dot.budget.daily" ? "daily" : "monthly";
        const current = dot.budget[key]; before = current.kind === "usd" ? current.usd : current.kind;
        patch.budget = { [key]: typeof value === "number" ? { kind: "usd", usd: value } : { kind: value } };
        label = key === "daily" ? "Dot 每日预算" : "Dot 每月预算";
        impact = "数字为美元上限，inherit 继承全局，none 取消此项上限。改变后续费用限制；不会自动恢复已经暂停的 Dot。"; break;
      }
      case "dot.responsibility.template": case "dot.responsibility.examples":
      case "dot.responsibility.exclusions": case "dot.responsibility.defaultDuty": {
        if (dot.role !== "specialist" || !dot.responsibility) return unavailable();
        const key = field.slice("dot.responsibility.".length) as "template" | "examples" | "exclusions" | "defaultDuty";
        before = dot.responsibility[key]; patch.responsibility = { ...dot.responsibility, [key]: value };
        label = "Dot 推荐职责 · " + key; impact = "仅修改推荐偏好；不授予项目、机器或执行权限。沿用当前职责版本，由领域命令递增。"; break;
      }
      default: return unavailable();
    }
    body = command("dot.update", patch);
  } else if (field.startsWith("provider.") || field.startsWith("searchSource.") || field.startsWith("mcpServer.")) {
    // Settings arrays replace the entire list. Copy the current list here and bind the preview to its revision.
    const settings = store.settings();
    rev = settingsVersion();
    const unique = <T,>(items: T[]) => items.length === 1 ? items[0]! : unavailable();
    if (field.startsWith("provider.")) {
      const providers = clone(settings.providers);
      const provider = unique(providers.filter(p => p.provider === target));
      targetLabel = provider.label;
      if (field === "provider.label") {
        before = provider.label; provider.label = value as string; label = "模型供应商显示名";
      } else {
        if (!provider.price) return unavailable();
        const key = field.slice("provider.price.".length) as keyof NonNullable<typeof provider.price>;
        before = provider.price[key] ?? null;
        if (value === null) delete provider.price.cacheWrite1hPerM;
        else provider.price[key] = value as number;
        label = "模型供应商估算单价（美元/百万 token） · " + key;
      }
      config = settings.providers;
      impact = "仅改该供应商显示名或估算单价，不变更地址和密钥。供应商资料变更会撤销相关 Dot 的受管会话授权，可能需要重新授权。单价不影响真实计费。";
      body = command("settings.update", { patch: { providers } });
    } else {
      const search = field.startsWith("searchSource.");
      const key = search ? "searchSources" : "mcpServers";
      const list = clone(settings.info[key]);
      const item = unique(list.filter(entry => entry.id === target));
      targetLabel = item.label;
      config = settings.info[key];
      label = search ? "搜索来源" : "信息搜集 MCP 服务";
      if (field.endsWith(".label")) {
        before = item.label; item.label = value as string; label += "显示名";
        impact = "只改显示名，原服务编号、地址、认证、工具选择和启停状态不变。";
      } else {
        before = item.enabled; item.enabled = value as boolean; label += "开关";
        impact = value ? "启用后，后续信息搜集可能把查询发往已配置的外部服务。请先在主控核对该编号的地址和工具。不会新增工具授权或修改联网审批策略。" :
          "后续信息搜集不再选用该来源，不撤回在途请求或已经发出的内容。";
      }
      body = command("settings.update", { patch: { info: { [key]: list } } });
    }
  } else if (field.startsWith("project.")) {
    const project = store.get("projects", target);
    if (!project) return unavailable();
    const key = field.slice("project.".length) as "name" | "description" | "defaultBranch";
    before = project[key]; targetLabel = project.name; label = "项目 · " + key;
    impact = key === "defaultBranch" ? "改变以后创建工作区时使用的默认分支；不切换已有工作区。" : "只更新项目说明和显示资料。";
    config = project; rev = revision(db, target, ["project.created", "project.updated"], ["project.create", "project.update", "effect.result"]);
    body = command("project.update", { projectId: target, [key]: value });
  } else if (field === "machine.maxConcurrentHostAgents") {
    const machine = store.get("machines", target);
    if (!machine || machine.pendingIdentity || ["identity_changed", "host_key_changed"].includes(machine.link.state)) return unavailable();
    before = machine.settings.maxConcurrentHostAgents; targetLabel = machine.name; label = "机器电脑任务并发";
    impact = "仅改变这台机器的电脑任务并发上限；不连接、断开、启停机器或终止已有执行。";
    config = { name: machine.name, sshAlias: machine.sshAlias, port: machine.port, enabled: machine.enabled,
      settings: machine.settings, identity: machine.identity, hostKeys: machine.hostKeys };
    rev = revision(db, target, ["machine.updated", "machine.deleted"], ["machine.create", "machine.update", "machine.delete", "machine.confirm_identity", "machine.confirm_host_key"]);
    body = command("machine.update", { machineId: target, settings: { maxConcurrentHostAgents: value } });
  } else if (field.startsWith("runtime.")) {
    const runtime = store.get("agentRuntimes", target);
    if (!runtime) return unavailable();
    targetLabel = runtime.name;
    const { status: _status, updatedAt: _updated, createdAt: _created, ...runtimeConfig } = runtime;
    config = runtimeConfig; dependencies = { settingsVersion: settingsVersion() };
    rev = revision(db, target, ["runtime.updated", "runtime.deleted"],
      ["runtime.create", "runtime.update", "runtime.delete", "runtime.install_result", "runtime.ensure_builtin", "machine.delete"]);
    const patch: Record<string, unknown> = { runtimeId: target };
    if (field === "runtime.name") {
      if (runtime.source === "machine" || runtime.machineId !== null) return unavailable();
      if (allRuntimes(store, runtime.createdAt).some(other => other.id !== target && other.name === value)) return unavailable();
      before = runtime.name; patch.name = value; label = "Agent 条目名字"; impact = "改变条目显示和以后按名字选择它的方式；不改已有 Agent 的模型。";
    } else if (field === "runtime.defaultModel") {
      if (!["claude", "acp", "antigravity"].includes(runtime.kind)) return unavailable();
      if (value !== null && runtime.status.models.length && !runtime.status.models.includes(value as string)) return unavailable();
      dependencies = { settingsVersion: settingsVersion(), models: runtime.status.models };
      before = runtime.defaultModel; patch.defaultModel = value; label = "Agent 条目默认模型";
      impact = "仅供以后未指定模型的新会话采用；不修改正在运行或已有 Agent 的模型、认证或连接。";
    } else if (field.startsWith("runtime.price.")) {
      if (!runtime.price) return unavailable();
      const key = field.slice("runtime.price.".length) as keyof NonNullable<typeof runtime.price>;
      before = runtime.price[key] ?? null; const next = { ...runtime.price };
      if (value === null) delete next.cacheWrite1hPerM;
      else next[key] = value as number;
      patch.price = next; label = "Agent 条目单价 · " + key;
      impact = "美元/百万 token，仅调整以后费用估算；不代表供应商实际扣费发生变化，不改历史记录。";
    } else if (field === "runtime.builtin.maxModelRequests" || field === "runtime.builtin.maxDurationMin") {
      if (runtime.kind !== "builtin" || !runtime.builtin) return unavailable();
      const key = field === "runtime.builtin.maxModelRequests" ? "maxModelRequests" : "maxDurationMin";
      before = runtime.builtin[key]; patch.builtin = { ...runtime.builtin, [key]: value };
      label = "轻量助手派活上限 · " + key;
      impact = "沿用已有模型，仅改每次派活的请求或时长上限；会重新检测，保存不代表探测完成或正在执行的任务已采用。";
    } else return unavailable();
    body = command("runtime.update", patch);
  } else if (field.startsWith("modelProfile.")) {
    const profile = store.get("modelProfiles", target);
    if (!profile) return unavailable();
    targetLabel = profile.name; config = profile;
    rev = revision(db, target, ["model_profile.updated", "model_profile.deleted"], ["model_profile.upsert", "model_profile.delete", "catalog.ensure_builtin"]);
    const next = clone(profile); next.origin = "user";
    if (field.startsWith("modelProfile.price.")) {
      if (!next.price || next.price.sourceKind !== "user_preference" || next.price.sourceUrl !== null) return unavailable();
      const key = field.slice("modelProfile.price.".length) as "inputPerM" | "outputPerM" | "cacheReadPerM" | "cacheWritePerM";
      before = next.price[key]; next.price[key] = value as number | null; label = "模型资料单价 · " + key;
      impact = "仅修改已有用户偏好报价的基础单价，保留有效期和条件；不冒充官方报价，不改变真实计费或历史工作流快照。";
    } else {
      switch (field) {
        case "modelProfile.name": before = profile.name; next.name = value as string; break;
        case "modelProfile.enabled": before = profile.enabled; next.enabled = value as boolean; break;
        case "modelProfile.requiresSupervision": before = profile.requiresSupervision; next.requiresSupervision = value as boolean; break;
        case "modelProfile.userNotes": before = profile.userNotes; next.userNotes = value as string; break;
        default: return unavailable();
      }
      label = "模型资料 · " + field.slice("modelProfile.".length);
      impact = "保存为用户资料，影响后续模型推荐和说明；不更改模型供应商、真实执行权限或历史工作流快照。";
    }
    body = command("model_profile.upsert", { profile: next });
  } else if (field === "skill.enabled") {
    const skill = store.get("skillPackages", target);
    if (!skill) return unavailable();
    before = skill.enabled; targetLabel = skill.title + " @ " + skill.version; label = "已安装 Skill 版本开关";
    impact = "仅切换指定已安装版本；以后新会话才取新的 Skill 快照，旧会话内容保持原样。不会安装或改写包。";
    config = { id: skill.id, skillId: skill.skillId, version: skill.version, contentHash: skill.contentHash, enabled: skill.enabled };
    rev = revision(db, target, ["skill_package.updated"], ["skill.install", "skill.set_enabled", "catalog.ensure_builtin"]);
    body = command("skill.set_enabled", { id: target, enabled: value });
  } else if (field === "schedule.title" || field === "schedule.catchUp") {
    const schedule = store.get("scheduledTasks", target);
    if (!schedule || schedule.status === "deleted" || !store.get("dots", schedule.dotId) || store.get("dots", schedule.dotId)!.archivedAt) return unavailable();
    const key = field === "schedule.title" ? "title" : "catchUp";
    before = schedule[key]; targetLabel = schedule.title; label = key === "title" ? "定时任务标题" : "定时任务补跑规则";
    impact = key === "title" ? "仅改标题；不改指令、触发时间或启停状态。" : "once 表示错过后补一次，skip 表示跳过；只改以后到点的处理规则，不立即发送指令。";
    config = { dotId: schedule.dotId, title: schedule.title, instruction: schedule.instruction, author: schedule.author,
      schedule: schedule.schedule, timezone: schedule.timezone, catchUp: schedule.catchUp, status: schedule.status, endsAt: schedule.endsAt };
    rev = revision(db, target, ["schedule.updated"], ["schedule.create", "schedule.update", "schedule.pause", "schedule.resume", "schedule.delete", "schedule.cancel", "dot.archive"]);
    body = command("schedule.update", { scheduleId: target, [key]: value });
  } else return unavailable();

  if ((before !== null && !["string", "number", "boolean"].includes(typeof before)) ||
      (typeof before === "string" && (before.length > 8000 || !objectTextIsSafe(before))) ||
      typeof before === "number" && !Number.isFinite(before) ||
      typeof targetLabel !== "string" || targetLabel.length > 240 || !objectTextIsSafe(targetLabel) || /[\r\n\t]/.test(targetLabel)) return unavailable();
  const version = createHash("sha256").update(canonical({ schema: 1, field, target, revision: rev, config, dependencies })).digest("hex");
  return { label, targetLabel, impact, before, body, version };
}
