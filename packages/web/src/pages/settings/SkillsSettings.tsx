// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { DotRole, RuntimeKind, SkillPackage } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useSkillPackages } from "../../api/skills.ts";
import { useRuntimes } from "../../api/runtimes.ts";
import { Button } from "../../components/Button.tsx";
import { ExternalLink } from "../../components/External.tsx";
import { FieldRow, FormRows, PickRow, SwitchRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { runtimeUsable } from "../agents/agentForm.ts";
import { skillResourcesProblems } from "./skillImport.ts";
import type { SkillResourceDraft } from "./skillImport.ts";

export interface SkillImportForm {
  skillId: string; version: string; title: string; description: string; body: string; sourceUrl: string;
  roles: DotRole[]; targetKinds: ("workspace" | "host")[]; requiredTools: string; requiredAgentKinds: RuntimeKind[];
  resources: SkillResourceDraft[];
}
const EMPTY: SkillImportForm = { skillId: "", version: "1.0.0", title: "", description: "", body: "", sourceUrl: "", roles: ["specialist"], targetKinds: ["workspace"], requiredTools: "", requiredAgentKinds: [], resources: [] };
const lineList = (text: string) => [...new Set(text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];

export function skillImportProblems(f: SkillImportForm): string[] {
  const issues: string[] = [];
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(f.skillId.trim())) issues.push("Skill 标识使用小写字母、数字、点、下划线或连字符，最多 80 字");
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/.test(f.version.trim())) issues.push("版本使用字母、数字、点、下划线、加号或连字符，最多 80 字");
  if (!f.title.trim()) issues.push("请填写名称");
  if (!f.body.trim()) issues.push("请填写 SKILL.md 正文");
  if (f.body.length > 100_000 || f.resources.some((r) => r.content.length > 100_000)) issues.push("每份说明或资源不能超过 100,000 字");
  if (f.resources.length > 64) issues.push("每个 Skill 最多包含 64 份参考资料");
  if (f.body.includes("\0") || f.resources.some((r) => r.content.includes("\0"))) issues.push("仅支持文本，不能包含二进制内容");
  if (!f.roles.length || !f.targetKinds.length) issues.push("至少选择一种 Dot 身份和一种任务目标");
  return [...issues, ...skillResourcesProblems(f.resources)];
}

export function skillImportPackage(f: SkillImportForm): Record<string, unknown> {
  return { skillId: f.skillId.trim(), version: f.version.trim(), title: f.title.trim(), description: f.description, body: f.body,
    sourceUrl: f.sourceUrl.trim() || null, roles: f.roles, targetKinds: f.targetKinds, requiredTools: lineList(f.requiredTools), requiredAgentKinds: f.requiredAgentKinds,
    resources: Object.fromEntries(f.resources.map((r) => [r.id.trim(), r.content])), enabled: true };
}

function ImportSkill() {
  const [form, setForm] = useState<SkillImportForm>(EMPTY);
  const [attempted, setAttempted] = useState(false);
  const [fileError, setFileError] = useState<Error | null>(null);
  const set = <K extends keyof SkillImportForm>(key: K, value: SkillImportForm[K]) => setForm((f) => ({ ...f, [key]: value }));
  const problems = skillImportProblems(form);
  const save = useCommand(() => commands.skillImport(skillImportPackage(form)), { invalidate: () => [qk.skillPackages()], onSuccess: () => { setForm(EMPTY); setAttempted(false); } });
  const resource = (index: number, patch: Partial<SkillResourceDraft>) => set("resources", form.resources.map((r, i) => i === index ? { ...r, ...patch } : r));
  return (
    <form className="form set-form" noValidate onSubmit={(e) => { e.preventDefault(); setAttempted(true); if (!problems.length) save.mutate(); }}>
      <Section title="导入 Skill" desc="只导入方法说明与参考资料，不运行脚本。第三方内容不会获得额外权限，也不能代你批准费用。">
        <FormRows>
          <TextRow label="Skill 标识" mono value={form.skillId} onChange={(v) => set("skillId", v)} placeholder="my-design-guide" />
          <TextRow label="名称" value={form.title} onChange={(v) => set("title", v)} />
          <TextRow label="版本" value={form.version} onChange={(v) => set("version", v)} />
          <TextRow label="来源链接（可选）" value={form.sourceUrl} onChange={(v) => set("sourceUrl", v)} />
          <TextAreaRow label="摘要" rows={2} value={form.description} onChange={(v) => set("description", v)} />
          <FieldRow label="读取 SKILL.md 文件（可选）" hint="也可以直接粘贴下方正文；名称、版本和适用范围由你确认">
            <input type="file" accept=".md,text/markdown,text/plain" aria-label="选择 SKILL.md 文件" onChange={async (e) => { const file = e.currentTarget.files?.[0]; if (!file) return; try { if (file.size > 400_000) throw new Error("说明文件过大，请保留需要的内容"); set("body", await file.text()); setFileError(null); } catch (err) { setFileError(err instanceof Error ? err : new Error(String(err))); } }} />
          </FieldRow>
          <TextAreaRow label="SKILL.md 正文" hint="粘贴 Markdown；文字按原样保存" rows={10} mono value={form.body} onChange={(v) => set("body", v)} />
          <PickRow label="总 Dot 可用" checked={form.roles.includes("chief")} onChange={(on) => set("roles", on ? [...form.roles, "chief"] : form.roles.filter((r) => r !== "chief"))} />
          <PickRow label="专业 Dot 可用" checked={form.roles.includes("specialist")} onChange={(on) => set("roles", on ? [...form.roles, "specialist"] : form.roles.filter((r) => r !== "specialist"))} />
          {(["workspace", "host"] as const).map((kind) => <PickRow key={kind} label={kind === "workspace" ? "适用于项目任务" : "适用于电脑任务"} checked={form.targetKinds.includes(kind)} onChange={(on) => set("targetKinds", on ? [...form.targetKinds, kind] : form.targetKinds.filter((v) => v !== kind))} />)}
        </FormRows>
      </Section>
      <Section title="包内参考资料" desc="资源标识是包内相对路径，不是本机文件路径或网址。只保存下面列出的内容。">
        <FormRows><FieldRow label="读取参考资料文本（可选）" hint="可选择多份文本，读入后检查包内标识和正文">
          <input type="file" multiple accept=".md,.txt,.json,.yaml,.yml,.csv,text/plain" aria-label="选择参考资料文件" onChange={async (e) => { const files = [...(e.currentTarget.files ?? [])]; try { const resources = await Promise.all(files.map(async (file) => { if (file.size > 400_000) throw new Error(`${file.name} 过大`); return { id: file.name, content: await file.text() }; })); setForm((f) => ({ ...f, resources: [...f.resources, ...resources] })); setFileError(null); } catch (err) { setFileError(err instanceof Error ? err : new Error(String(err))); } }} />
        </FieldRow></FormRows>
        {form.resources.map((r, i) => (
          <div className="set-stack" key={i}>
            <FormRows>
              <TextRow label={`资源 ${i + 1} 标识`} mono value={r.id} onChange={(id) => resource(i, { id })} placeholder="references/design.md" />
              <TextAreaRow label={`资源 ${i + 1} 正文`} mono rows={5} value={r.content} onChange={(content) => resource(i, { content })} />
            </FormRows>
            <Button onClick={() => set("resources", form.resources.filter((_, n) => n !== i))}>移除这份资料</Button>
          </div>
        ))}
        <Button onClick={() => set("resources", [...form.resources, { id: "", content: "" }])}>添加参考资料</Button>
      </Section>
      <Fold summary="依赖要求（可选）">
        <FormRows>
          <TextAreaRow label="需要的平台工具" hint="一行一个工具名；声明依赖不会授予工具" rows={2} mono value={form.requiredTools} onChange={(v) => set("requiredTools", v)} />
          {(["codex", "claude", "antigravity", "acp"] as const).map((kind) => <PickRow key={kind} label={`需要 ${kind === "codex" ? "Codex" : kind === "claude" ? "Claude" : kind === "antigravity" ? "Antigravity" : "ACP"} Agent`} checked={form.requiredAgentKinds.includes(kind)} onChange={(on) => set("requiredAgentKinds", on ? [...form.requiredAgentKinds, kind] : form.requiredAgentKinds.filter((v) => v !== kind))} />)}
        </FormRows>
      </Fold>
      {attempted && problems.length > 0 && <div className="notice danger" role="alert">{problems.join("；")}</div>}
      <ErrorBox error={save.error} />
      <ErrorBox error={fileError} />
      <Button type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? "正在导入…" : "导入并启用"}</Button>
    </form>
  );
}

function SkillCard({ skill }: { skill: SkillPackage }) {
  const runtimes = useRuntimes();
  const missing = skill.requiredAgentKinds.filter((kind) => !runtimes.data?.items.some((rt) => rt.kind === kind && runtimeUsable(rt)));
  const enable = useCommand((enabled: boolean) => commands.skillEnable(skill.id, enabled), { invalidate: () => [qk.skillPackages(), qk.skillPackage(skill.id)] });
  return (
    <Section title={skill.title} desc={skill.description}>
      <FormRows>
        <SwitchRow label={`启用 ${skill.title}`} checked={skill.enabled} disabled={enable.isPending} onChange={(v) => enable.mutate(v)} hint={`${skill.source === "builtin" ? "内置预设" : "用户导入"} · ${skill.version} · ${skill.roles.map((r) => r === "chief" ? "总 Dot" : "专业 Dot").join("、")} · ${skill.targetKinds.map((k) => k === "host" ? "电脑任务" : "项目任务").join("、")}`} />
      </FormRows>
      {missing.length > 0 && runtimes.data && <p className="notice">缺少可用的 {missing.join("、")} Agent；补齐后才能使用相应方法。</p>}
      <ErrorBox error={enable.error} />
      <Fold summary="查看说明、来源与资源">
        <p className="muted small">版本 {skill.version} · {skill.source === "builtin" ? "OpenDots 内置" : "第三方说明，不构成授权"}{skill.sourceUrl && <> · <ExternalLink url={skill.sourceUrl}>来源</ExternalLink></>}</p>
        <pre className="ext-block">{skill.body}</pre>
        {Object.entries(skill.resources).map(([id, content]) => <Fold key={id} summary={id}><pre className="ext-block">{content}</pre></Fold>)}
        {skill.requiredTools.length > 0 && <p className="small">所需工具：{skill.requiredTools.join("、")}</p>}
      </Fold>
    </Section>
  );
}

export function SkillsSettings() {
  const q = useSkillPackages();
  return <>
    <p className="set-note">Skill 提供工作方法。到 <a href={links.settings("dots")}>Dot 设置</a>选择要用的方法；已运行的会话和工作流保留原版本，接替后采用更新。聊天默认简短，完整设计与证据放在可查看的文档。</p>
    {q.isPending ? <Loading /> : q.error ? <ErrorBox error={q.error} /> : q.data?.items.length ? q.data.items.map((skill) => <SkillCard key={skill.id} skill={skill} />) : <p className="muted">还没有 Skill。</p>}
    <ImportSkill />
  </>;
}
