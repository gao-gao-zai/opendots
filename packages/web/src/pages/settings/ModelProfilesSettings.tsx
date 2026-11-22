// SPDX-License-Identifier: GPL-3.0-or-later
import { Fragment, useState } from "react";
import type { ModelProfile, ModelRole, PriceCondition, RuntimeKind } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { useModelProfiles } from "../../api/modelProfiles.ts";
import { qk } from "../../api/keys.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ExternalLink } from "../../components/External.tsx";
import { FormRows, NumberRow, PickRow, SelectRow, SwitchRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { Tag } from "../../components/Status.tsx";
import { ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { MODEL_ROLE_LABELS, MODEL_SOURCE_LABELS, modelSourceLabel, priceConditionText, profileOverride, tokenPriceText } from "./modelProfiles.ts";

const ROLES = Object.keys(MODEL_ROLE_LABELS) as ModelRole[];
const PRICES = [["inputPerM", "输入"], ["outputPerM", "输出"], ["cacheReadPerM", "缓存读取"], ["cacheWritePerM", "缓存写入"]] as const;
const split = (s: string) => [...new Set(s.split(/\r?\n/).map((v) => v.trim()).filter(Boolean))];
function blankProfile(): ModelProfile {
  const now = new Date().toISOString();
  return { id: "", name: "", provider: "", modelIds: [], runtimeKinds: [], preferredRoles: [], avoidRoles: [], requiresSupervision: false, claims: [], price: null, enabled: true, userNotes: "", origin: "user", createdAt: now, updatedAt: now };
}

export function ModelProfileEditor({ profile, onClose }: { profile?: ModelProfile; onClose: () => void }) {
  const [form, setForm] = useState<ModelProfile>(profile ?? blankProfile);
  const [modelIds, setModelIds] = useState((profile?.modelIds ?? []).join("\n"));
  const [attempted, setAttempted] = useState(false);
  const set = <K extends keyof ModelProfile>(key: K, value: ModelProfile[K]) => setForm((f) => ({ ...f, [key]: value }));
  const issues = [!form.id.trim() && "请填写资料标识", !form.name.trim() && "请填写名称", !form.provider.trim() && "请填写实际提供方", !split(modelIds).length && "至少填写一个实际模型 ID 或别名", ...PRICES.map(([key]) => form.price?.[key] !== null && form.price?.[key] !== undefined && form.price[key]! < 0 && "价格不能为负数")].filter(Boolean);
  const save = useCommand(() => {
    const patch = { ...form, modelIds: split(modelIds) };
    return commands.modelProfileSave(profileOverride(profile ?? form, patch, new Date().toISOString()));
  }, { invalidate: () => [qk.modelProfiles()], onSuccess: onClose });
  const price = form.price;
  const condition = (index: number, patch: Partial<PriceCondition>) => price && set("price", { ...price, conditions: price.conditions.map((c, i) => i === index ? { ...c, ...patch } : c) });
  return (
    <form className="form set-form" noValidate onSubmit={(e) => { e.preventDefault(); setAttempted(true); if (!issues.length) save.mutate(); }}>
      <FormRows>
        {!profile && <TextRow label="资料标识" mono value={form.id} onChange={(v) => set("id", v)} />}
        <TextRow label="名称" value={form.name} onChange={(v) => set("name", v)} />
        <TextRow label="实际提供方" hint="按实际计费方记录，别名不能套用另一家提供方的价格" value={form.provider} onChange={(v) => set("provider", v)} />
        <TextAreaRow label="实际模型 ID / 别名" hint="一行一个；路由还会核对驱动当前能否调用" rows={3} mono value={modelIds} onChange={setModelIds} />
        {(["codex", "claude", "acp"] as RuntimeKind[]).map((kind) => <PickRow key={kind} label={`适用 ${kind} 驱动`} checked={form.runtimeKinds.includes(kind)} onChange={(on) => set("runtimeKinds", on ? [...form.runtimeKinds, kind] : form.runtimeKinds.filter((v) => v !== kind))} />)}
        <SwitchRow label="参与候选选择" checked={form.enabled} onChange={(v) => set("enabled", v)} />
      </FormRows>
      <Section title="你的使用偏好" desc="保留公开资料与实测来源。这里的选择作为用户覆盖，不代表模型的固定能力排名。">
        <FormRows>
          {ROLES.map((role) => <PickRow key={role} label={`偏好用于${MODEL_ROLE_LABELS[role]}`} checked={form.preferredRoles.includes(role)} onChange={(on) => { set("preferredRoles", on ? [...form.preferredRoles, role] : form.preferredRoles.filter((r) => r !== role)); if (on) set("avoidRoles", form.avoidRoles.filter((r) => r !== role)); }} />)}
          {ROLES.map((role) => <PickRow key={role} label={`避免用于${MODEL_ROLE_LABELS[role]}`} checked={form.avoidRoles.includes(role)} onChange={(on) => { set("avoidRoles", on ? [...form.avoidRoles, role] : form.avoidRoles.filter((r) => r !== role)); if (on) set("preferredRoles", form.preferredRoles.filter((r) => r !== role)); }} />)}
          <SwitchRow label="需要明确目标与监督" checked={form.requiresSupervision} onChange={(v) => set("requiresSupervision", v)} />
          <TextAreaRow label="你的备注" rows={3} value={form.userNotes} onChange={(v) => set("userNotes", v)} />
        </FormRows>
      </Section>
      <Section title="价格资料" desc="每百万 token、美元。留空表示未知；条件价不会被当作所有请求的报价，也不承诺硬性花费封顶。">
        <FormRows>
          <SwitchRow label="记录价格资料" checked={!!price} onChange={(on) => set("price", on ? { currency: "USD", unit: "million_tokens", inputPerM: null, outputPerM: null, cacheReadPerM: null, cacheWritePerM: null, sourceKind: "user_preference", sourceUrl: null, checkedAt: new Date().toISOString().slice(0, 10), expiresAt: null, conditions: [] } : null)} />
          {price && <>
            {PRICES.map(([key, name]) => <NumberRow key={key} label={`${name}价格`} value={price[key]} min={0} step="any" prefix="$" onChange={(v) => set("price", { ...price, [key]: v })} />)}
            <SelectRow label="价格来源类型" value={price.sourceKind} options={Object.entries(MODEL_SOURCE_LABELS).map(([value, label]) => ({ value, label }))} onChange={(v) => set("price", { ...price, sourceKind: v as typeof price.sourceKind })} />
            <TextRow label="价格来源链接" value={price.sourceUrl ?? ""} onChange={(v) => set("price", { ...price, sourceUrl: v.trim() || null })} />
            <TextRow label="核对日期" hint="例如 2026-11-22" value={price.checkedAt} onChange={(v) => set("price", { ...price, checkedAt: v })} />
            <TextRow label="需更新日期（可选）" value={price.expiresAt ?? ""} onChange={(v) => set("price", { ...price, expiresAt: v.trim() || null })} />
          </>}
        </FormRows>
        {price?.conditions.map((c, i) => <Fold key={i} summary={`条件 ${i + 1}：${c.description || "尚未填写"}`}>
          <FormRows>
            <TextRow label="条件说明" value={c.description} onChange={(v) => condition(i, { description: v })} />
            <NumberRow label="提示长度超过（token）" value={c.contextTokensGt ?? null} min={0} step={1} onChange={(v) => condition(i, { contextTokensGt: v ?? undefined })} />
            <TextRow label="生效日期（可选）" value={c.startsAt ?? ""} onChange={(v) => condition(i, { startsAt: v || undefined })} />
            <TextRow label="截止日期（可选）" value={c.endsAt ?? ""} onChange={(v) => condition(i, { endsAt: v || undefined })} />
            <TextRow label="服务档（可选）" value={c.serviceTier ?? ""} onChange={(v) => condition(i, { serviceTier: v || undefined })} />
            <TextRow label="区域（可选）" value={c.region ?? ""} onChange={(v) => condition(i, { region: v || undefined })} />
            <NumberRow label="价格倍数（可选）" value={c.factor ?? null} min={0.01} step="any" onChange={(v) => condition(i, { factor: v ?? undefined })} />
            {PRICES.map(([key, name]) => <NumberRow key={key} label={`条件${name}价格`} value={c[key] ?? null} min={0} step="any" prefix="$" onChange={(v) => condition(i, { [key]: v ?? undefined })} />)}
          </FormRows>
          <p className="small">{priceConditionText(c)}</p>
          <Button onClick={() => set("price", { ...price, conditions: price.conditions.filter((_, n) => n !== i) })}>移除此条件</Button>
        </Fold>)}
        {price && <Button onClick={() => set("price", { ...price, conditions: [...price.conditions, { description: "" }] })}>添加条件价格</Button>}
      </Section>
      {attempted && issues.length > 0 && <p className="notice danger" role="alert">{issues.join("；")}</p>}
      <ErrorBox error={save.error} />
      <div className="actions-row"><Button type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? "正在保存…" : "保存用户覆盖"}</Button><Button onClick={onClose}>取消</Button></div>
    </form>
  );
}

function ProfileCard({ profile }: { profile: ModelProfile }) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const remove = useCommand(() => commands.modelProfileDelete(profile.id), { invalidate: () => [qk.modelProfiles()], onSuccess: () => setDeleting(false) });
  const p = profile.price;
  const stale = p?.expiresAt && new Date(p.expiresAt).getTime() <= Date.now();
  return <Section title={profile.name} desc={`${profile.provider} · ${profile.modelIds.join("、")}`}>
    {editing ? <ModelProfileEditor profile={profile} onClose={() => setEditing(false)} /> : <>
      <p className="small">{profile.origin === "user" ? <Tag>用户覆盖</Tag> : <Tag>内置候选资料</Tag>} {!profile.enabled && <Tag>已停用</Tag>} {profile.requiresSupervision && <Tag>需要监督</Tag>}</p>
      {profile.preferredRoles.length > 0 && <p>偏好：{profile.preferredRoles.map((r) => MODEL_ROLE_LABELS[r]).join("、")}</p>}
      {profile.avoidRoles.length > 0 && <p>避免：{profile.avoidRoles.map((r) => MODEL_ROLE_LABELS[r]).join("、")}</p>}
      {profile.userNotes && <p className="msg-text">你的备注：{profile.userNotes}</p>}
      <Fold summary="特点与证据来源">
        {profile.claims.length ? profile.claims.map((claim, i) => <div key={i} className="card card-pad">
          <p className="msg-text">{claim.text}</p>
          <p className="muted small">{modelSourceLabel(claim.sourceKind)} · {claim.checkedAt} · {claim.confidence === "reproduced" ? "已复现" : claim.confidence === "reported" ? "来源报告，未经独立复现" : "尚未核实"}{claim.sourceUrl && <> · <ExternalLink url={claim.sourceUrl}>查看来源</ExternalLink></>}</p>
        </div>) : <p className="muted">暂无有来源的特点记录。</p>}
      </Fold>
      <Fold summary={`价格：${p ? `${tokenPriceText(p.inputPerM, p.currency, p.unit)} 输入 / ${tokenPriceText(p.outputPerM, p.currency, p.unit)} 输出` : "未知"}`}>
        {p ? <>
          <dl className="kv">{PRICES.map(([key, name]) => <Fragment key={key}><dt>{name}</dt><dd>{tokenPriceText(p[key], p.currency, p.unit)}</dd></Fragment>)}</dl>
          <p className="muted small">{modelSourceLabel(p.sourceKind)} · 核对于 {p.checkedAt}{p.sourceUrl && <> · <ExternalLink url={p.sourceUrl}>价格来源</ExternalLink></>}</p>
          {stale && <p className="notice">价格资料已到更新日期，请先核对；当前报价不能准确估算。</p>}
          {p.conditions.map((c, i) => <p key={i} className="small">{priceConditionText(c)}</p>)}
          <p className="muted small">订阅、缓存、提示长度、服务档和时段可能改变实际费用。未知费用不计为零，也不表示已有硬性封顶。</p>
        </> : <p>尚无适用于这个提供方的已核对价格，无法准确估算。</p>}
      </Fold>
      <div className="actions-row"><Button onClick={() => setEditing(true)}>修改偏好与资料</Button>{profile.origin === "user" && <Button onClick={() => setDeleting(true)}>删除资料</Button>}</div>
    </>}
    <ConfirmDialog open={deleting} title={`删除“${profile.name}”资料？`} confirmLabel="删除资料" confirmVariant="danger" pending={remove.isPending} error={remove.error} onConfirm={() => remove.mutate()} onCancel={() => setDeleting(false)}>已批准或正在运行的分工仍保留原资料快照。</ConfirmDialog>
  </Section>;
}

export function ModelProfilesSettings() {
  const q = useModelProfiles();
  const [adding, setAdding] = useState(false);
  return <>
    <p className="set-note">这些资料帮助选择执行者，不自动更换 Dot 大脑，也不触发付费测评。你的明确选择优先；用户偏好、官方自述、社区观察和本地验收分别保留。</p>
    {q.isPending ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : q.data?.items.map((p) => <ProfileCard key={p.id} profile={p} />)}
    {adding ? <Section title="添加模型资料"><ModelProfileEditor onClose={() => setAdding(false)} /></Section> : <Button onClick={() => setAdding(true)}>添加模型资料</Button>}
  </>;
}
