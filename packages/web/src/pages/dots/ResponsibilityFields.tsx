// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { Responsibility } from "@opendots/contracts";
import { Button } from "../../components/Button.tsx";
import { FormRows, PickRow, SelectRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import type { DotFormState } from "./dotForm.ts";
import { draftOf, readDraft, templateFields, templates } from "./responsibilityForm.ts";

const key = "opendots.responsibility.draft";

export function clearProfileDraft() {
  try { sessionStorage.removeItem(key); } catch { /* 浏览器可能禁用存储 */ }
}

export function TemplatePicker({ form, change }: { form: DotFormState; change: (p: Partial<DotFormState>) => void }) {
  const [notice, setNotice] = useState("");
  function draft(op: "save" | "restore" | "clear") {
    try {
      if (op === "save") {
        sessionStorage.setItem(key, draftOf(form));
        setNotice("已保存在当前标签页，未加入名册。");
      } else if (op === "restore") {
        const raw = sessionStorage.getItem(key);
        if (!raw) return setNotice("当前标签页没有职责草稿。");
        change(readDraft(raw));
        setNotice("已恢复文字，请自行核对模型与授权。");
      } else {
        sessionStorage.removeItem(key);
        setNotice("草稿已删除。");
      }
    } catch { setNotice("无法访问草稿，请检查浏览器存储设置或草稿内容。"); }
  }
  return <Section title="想让它长期负责什么？" desc="模板只预填文字，切换会替换职责和示例。项目、机器和电脑权限由你另选。">
    <FormRows>
      <SelectRow label="职责模板" value={form.responsibility.template} onChange={(v) => change(templateFields(v, form))} options={templates} />
    </FormRows>
    <p className="set-note">暂存只保留名字、职责和示例，不保存权限或模型。关闭标签页后失效。</p>
    <div className="goal-actions">
      <Button size="sm" onClick={() => draft("save")}>暂存职责</Button>
      <Button size="sm" onClick={() => draft("restore")}>恢复草稿</Button>
      <Button size="sm" onClick={() => draft("clear")}>删除草稿</Button>
      <span role="status">{notice}</span>
    </div>
  </Section>;
}

export function ResponsibilityFields({ form, change, projectName, machineName }: {
  form: DotFormState; change: (r: Responsibility) => void; projectName: (id: string) => string; machineName: (id: string) => string;
}) {
  const r = form.responsibility;
  const set = (p: Partial<Responsibility>) => change({ ...r, ...p });
  return <>
    <TextAreaRow label="常见任务" hint="每项职责可填写最多 2000 字的示例。" value={r.examples} onChange={(examples) => set({ examples })} />
    <TextAreaRow label="明确不接的事务" hint="推荐时展示。实际权限仍由资源授权和权限上限限制。" value={r.exclusions} onChange={(exclusions) => set({ exclusions })} />
    <TextRow label="默认负责的职责" maxLength={80} hint="可选，如“前端维护”。清空撤销。同一职责有多位默认负责人时仍需选择。" value={r.defaultDuty} onChange={(defaultDuty) => set({ defaultDuty })} />
    {form.projectIds.map((id) => <PickRow key={id} label={"项目默认负责人 · " + projectName(id)} checked={r.defaultProjects.includes(id)}
      onChange={(on) => set({ defaultProjects: on ? [...r.defaultProjects, id] : r.defaultProjects.filter((v) => v !== id) })} />)}
    {form.allowHostAgents && [null, ...form.hostMachineIds].map((id) => <PickRow key={id ?? "local"} label={"电脑默认负责人 · " + (id ? machineName(id) : "本机")} checked={r.defaultMachines.includes(id)}
      onChange={(on) => set({ defaultMachines: on ? [...r.defaultMachines, id] : r.defaultMachines.filter((v) => v !== id) })} />)}
  </>;
}
