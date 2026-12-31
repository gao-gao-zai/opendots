// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { CONFIG_FIELDS, ConfigField, ConfigEdit, ReferenceEdit, objectTextIsSafe,
  type ConfigValue, type CommandBody, type ImportChange, type ImportPreview } from "@opendots/contracts";
import { sha256Hex } from "@opendots/core";
import type { CommandBus } from "../bus/command-bus.ts";
import type { Db } from "../db/database.ts";
import { HttpError } from "../http/errors.ts";
import type { Clock, ReadStore } from "../types.ts";
import { previewObjectEdit } from "./objects.ts";

interface Dependencies {
  db: Db; store: ReadStore; clock: Clock; redactText?: (text: string) => string;
  vault: { verifyBotOwner(passphrase: string): Promise<void> };
  bus: Pick<CommandBus, "submitGuarded">;
}
type GlobalChange = (field: Exclude<ConfigField, "patrolIntervalMin">, value: ConfigValue) =>
  { before: ConfigValue; patch: Record<string, unknown>; version: string };
type Pending = { edit: ConfigEdit; preview: ImportPreview };
const stale = (): never => { throw new HttpError("conflict", "本次预览已失效，请重新核对方案和当前配置"); };

// No server addresses or credentials can be chosen by a model. Only the named leaf changes.
function referenceChange({ db, store }: Dependencies, edit: ReferenceEdit) {
  const s = store.settings();
  const { field, value } = edit;
  let version = String(db.get<{ v: number }>("SELECT coalesce(max(sequence),0) v FROM events WHERE event_type='settings.updated'")!.v);
  let before: ConfigValue;
  let patch: Record<string, unknown>;
  let impact: string;
  if (field === "agents.defaultRuntime") {
    const rt = typeof value === "string" && store.get("agentRuntimes", value);
    if (!rt || !rt.enabled || rt.machineId) throw new HttpError("bad_request", "请选择已启用的本机运行时");
    before = s.agents.defaultRuntime;
    patch = { agents: { defaultRuntime: value } };
    version += ":" + db.get<{ v: number }>(
      "SELECT coalesce(max(e.sequence),0) v FROM events e JOIN command_receipts r ON r.command_id=e.command_id " +
      "WHERE e.event_type IN ('runtime.updated','runtime.deleted') AND r.command_type IN " +
      "('runtime.create','runtime.update','runtime.delete','runtime.install_result','runtime.ensure_builtin') AND json_extract(e.payload_json,'$.id')=?", rt.id)!.v;
    const { status: _status, updatedAt: _updated, ...config } = rt;
    version += ":" + sha256Hex(JSON.stringify(config));
    impact = "后续未指定执行器的任务可能使用另一运行时、账号及费用标准。请核对目标编号。";
  } else if (field === "defaultOrchestrationGuide" || field === "defaultChiefOrchestrationGuide") {
    before = s[field];
    patch = { [field]: value };
    impact = "会改变沿用默认指引的 Dot 的后续模型输入。核对全文，清空后使用内置指引。";
  } else if (field === "codex.defaultModel") {
    before = s.codex.defaultModel;
    patch = { codex: { defaultModel: value } };
    impact = "后续 Codex 执行可能采用不同费用和能力的模型。清空后使用原生默认值。";
  } else {
    const group = field.startsWith("info.") ? "info" : "approvalReview";
    const current = s[group].model;
    if (!current) throw new HttpError("bad_request", "请先在主控配置对应模型的供应商和凭据");
    const key = field.endsWith(".modelId") ? "modelId" : field.endsWith(".reasoning") ? "reasoning" : "contextWindow";
    before = current[key];
    patch = { [group]: { model: { [key]: value } } };
    impact = (group === "info" ? "信息搜集" : "独立审核") + "后续请求将使用新参数，费用或判断可能变化。供应商、地址与密钥不变。";
  }
  if (typeof before === "string" && !objectTextIsSafe(before)) return stale();
  return { before, patch, version, impact, label: field };
}

/** One expiring, session-bound preview. The client cannot provide a patch or replace the target on approval. */
export class ConfigImports {
  private readonly pending = new Map<string, Pending>();
  private readonly applied = new Map<string, { edit: ConfigEdit; preview: ImportPreview; version: string; expires: number }>();
  private readonly deps: Dependencies;
  private readonly active: (owner: string) => boolean;
  private readonly global: GlobalChange;
  constructor(deps: Dependencies, active: (owner: string) => boolean, global: GlobalChange) {
    this.deps = deps;
    this.active = active;
    this.global = global;
  }

  private plan(edit: ConfigEdit) {
    if ("target" in edit) return previewObjectEdit(this.deps.db, this.deps.store, edit);
    const ref = ReferenceEdit.safeParse(edit);
    const build = () => {
      if (ref.success) return referenceChange(this.deps, ref.data);
      const key = ConfigField.parse(edit.field);
      if (key === "patrolIntervalMin") return stale();
      const { label, impact } = CONFIG_FIELDS[key];
      return { ...this.global(key, edit.value), label, impact };
    };
    const { patch, ...meta } = build();
    const body: CommandBody = { type: "settings.update", payload: { patch } };
    return { ...meta, body, targetLabel: "全局设置" };
  }

  private prepare(edit: ConfigEdit, id: string, expires: number) {
    const { label, impact, targetLabel, before, version, body } = this.plan(edit);
    const strings = [edit.value, before, targetLabel, "target" in edit ? edit.target : null];
    if (strings.some(v => typeof v === "string" && (!objectTextIsSafe(v) ||
      (this.deps.redactText && this.deps.redactText(v) !== v))))
      throw new HttpError("bad_request", "配置中疑似含有敏感信息，请在主控专用入口核对");
    if (before === edit.value) throw new HttpError("bad_request", "当前配置已是目标值，无需更改");
    const publicData = { id, expires, label, field: edit.field, impact, targetLabel, before, after: edit.value,
      ...("target" in edit ? { target: edit.target } : {}) };
    // Full command payloads may include references needed to preserve existing siblings. Never serialize them to the UI.
    const digest = sha256Hex(JSON.stringify([publicData, version, body]));
    return { body, preview: { ...publicData, digest } };
  }

  async change(input: ImportChange, owner: string, connected: () => boolean) {
    const { clock, bus, vault, store } = this.deps;
    const valid = () => connected() && this.active(owner);
    if (!valid()) return stale();
    for (const [key, p] of this.pending) if (p.preview.expires <= clock.nowMs()) this.pending.delete(key);
    for (const [key, saved] of this.applied) if (saved.expires <= clock.nowMs()) this.applied.delete(key);
    if (input.action === "restore") {
      const saved = this.applied.get(owner);
      if (!saved || saved.preview.id !== input.id || saved.preview.digest !== input.digest) return stale();
      const current = this.plan(saved.edit);
      if (current.before !== saved.edit.value || current.version !== saved.version) return stale();
      const parsed = ConfigEdit.safeParse({ ...saved.edit, value: saved.preview.before });
      if (!parsed.success) return stale();
      const reverse = parsed.data;
      const { preview } = this.prepare(reverse, randomUUID(), clock.nowMs() + 180_000);
      this.pending.set(owner, { edit: reverse, preview });
      this.applied.delete(owner);
      return preview;
    }
    if (input.action === "preview") {
      this.pending.delete(owner);
      const { preview } = this.prepare(input.edit, randomUUID(), clock.nowMs() + 180_000);
      this.pending.set(owner, { edit: input.edit, preview });
      return preview;
    }
    const p = this.pending.get(owner);
    if (!p || p.preview.id !== input.id || p.preview.digest !== input.digest) return stale();
    const { id, expires, digest } = p.preview;
    const commandId = "cmd:config-import:" + id;
    const current = () => {
      if (!valid() || this.pending.get(owner) !== p || clock.nowMs() >= expires || store.receipt(commandId)) return false;
      try { return this.prepare(p.edit, id, expires).preview.digest === digest; } catch { return false; }
    };
    if (!current()) return stale();
    await vault.verifyBotOwner(input.passphrase);
    if (!current()) return stale();
    const { body } = this.prepare(p.edit, id, expires);
    const result = await bus.submitGuarded({ actor: "user", commandId, issuedAt: clock.now(), body }, current);
    if (this.pending.get(owner) === p) this.pending.delete(owner);
    if (result.status !== "accepted" || result.duplicate) return stale();
    let verified = false;
    let canRestore = false;
    this.applied.delete(owner);
    try {
      const readback = this.plan(p.edit);
      verified = readback.before === p.edit.value;
      const reverse = ConfigEdit.safeParse({ ...p.edit, value: p.preview.before });
      if (verified && reverse.success) {
        // Previous values from native forms need not be valid imports.
        const expires = clock.nowMs() + 180_000;
        this.prepare(reverse.data, randomUUID(), expires);
        this.applied.set(owner, { edit: p.edit, preview: p.preview, version: readback.version, expires });
        canRestore = true;
      }
    } catch { /* A saved command does not prove the target remains readable or unchanged. */ }
    return { id, digest, saved: true, commandId, verified, canRestore };
  }
}
