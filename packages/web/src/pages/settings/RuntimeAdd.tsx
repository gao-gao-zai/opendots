// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 外部智能体底下的两个按钮在抽屉里打开的内容（m4-spec 11.2 第一条、4.7、3.7）：
// - 从注册表添加：列出官方 ACP 注册表里的智能体（名字、说明、版本、发布方式），点"添加"发 runtime.create（来源 registry）；
// - 填本地命令：名字、命令、参数、不含密钥的环境变量、按档位的设置，发 runtime.create（来源 local）。
// 新加的条目一律停用；加好回到卡片列表，在卡片上安装、检测、选密钥、启用。
import { useState } from "react";
import type { FormEvent } from "react";
import { useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { runtimeCommands, useAcpRegistry, useRuntimes } from "../../api/runtimes.ts";
import type { AcpRegistryEntry } from "../../api/runtimes.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { SearchBox } from "../../components/Controls.tsx";
import { TextArea, TextField } from "../../components/fields.tsx";
import { Tag } from "../../components/Status.tsx";
import { Empty, ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { rtText, t } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import { LevelsEditor } from "./RuntimeCard.tsx";
import {
  RUNTIME_NAME_MAX,
  emptyLaunchForm,
  hasBlockingProblem,
  installMethods,
  launchFormProblems,
  localCreateBody,
  plainQuotes,
  registryCreateBody,
} from "./runtimeForm.ts";
import type { LaunchForm } from "./runtimeForm.ts";

const back = () => navigate(links.settings("runtimes"));

/** 搜索：名字、编号、说明里有就算。 */
export function matchRegistry(entry: Pick<AcpRegistryEntry, "id" | "name" | "description">, q: string): boolean {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  return [entry.name, entry.id, entry.description].some((x) => x.toLowerCase().includes(s));
}

export function RegistryList() {
  const registry = useAcpRegistry(true);
  const runtimes = useRuntimes();
  const [q, setQ] = useState("");
  const create = useCommand((entry: AcpRegistryEntry) => runtimeCommands.create(registryCreateBody(entry, (runtimes.data?.items ?? []).map((r) => r.name))), {
    invalidate: () => [qk.runtimes(), qk.system()],
    onSuccess: back,
  });
  const added = new Set((runtimes.data?.items ?? []).map((r) => r.launch?.registryId).filter(Boolean));
  const items = registry.data?.items ?? [];
  const shown = items.filter((e) => matchRegistry(e, q));
  return (
    <div className="rt-reg">
      <p className="set-note">{rtText.registryNote}</p>
      {registry.isPending ? (
        <Loading />
      ) : registry.error ? (
        <ErrorBox error={registry.error} />
      ) : items.length === 0 ? (
        <Empty>{rtText.registryEmpty}</Empty>
      ) : (
        <>
          <SearchBox value={q} onChange={setQ} placeholder={rtText.registrySearch} className="rt-reg-search" />
          {shown.length === 0 ? (
            <Empty>{rtText.registryNoMatch}</Empty>
          ) : (
            <ul className="rt-reg-list">
              {shown.map((e) => {
                const isAdded = added.has(e.id);
                const adding = create.isPending && create.variables?.id === e.id;
                return (
                  <li key={e.id} className="rt-reg-item">
                    <div className="rt-reg-main">
                      <div className="rt-reg-title">
                        <span className="rt-reg-name">{plainQuotes(e.name)}</span>
                        <span className="rt-reg-ver">{e.version}</span>
                      </div>
                      {e.description && <div className="rt-reg-desc">{plainQuotes(e.description)}</div>}
                      <div className="rt-reg-meta">
                        {installMethods(e).map((m) => (
                          <Tag key={m}>{m}</Tag>
                        ))}
                        {e.license && <span>{e.license}</span>}
                      </div>
                      {create.error && create.variables?.id === e.id && <ErrorBox error={create.error} />}
                    </div>
                    {isAdded ? (
                      <span className="rt-reg-added">{rtText.registryAdded}</span>
                    ) : (
                      <Button size="sm" disabled={create.isPending} onClick={() => create.mutate(e)}>
                        {adding ? t.common.saving : rtText.registryAdd}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

export function LocalRuntimeForm() {
  const [form, setForm] = useState<LaunchForm>(emptyLaunchForm);
  const [tried, setTried] = useState(false);
  const create = useCommand((f: LaunchForm) => runtimeCommands.create(localCreateBody(f)), {
    invalidate: () => [qk.runtimes(), qk.system()],
    onSuccess: back,
  });
  const p = launchFormProblems(form);
  const blocking = [p.name, p.command, p.env].filter((x): x is string => !!x);
  const set = (patch: Partial<LaunchForm>) => setForm({ ...form, ...patch });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!hasBlockingProblem(p) && !create.isPending) create.mutate(form);
  };
  return (
    <form className="form rt-add-form" onSubmit={submit} noValidate>
      <p className="set-note">{rtText.localNote}</p>
      <TextField label={rtText.name} hint={rtText.nameHint} maxLength={RUNTIME_NAME_MAX} value={form.name} onChange={(name) => set({ name })} />
      <TextField label={rtText.command} hint={rtText.commandHint} value={form.command} onChange={(command) => set({ command })} />
      <TextArea label={rtText.args} hint={rtText.argsHint} rows={3} mono value={form.args} onChange={(args) => set({ args })} />
      <TextArea label={rtText.env} hint={rtText.envHint} rows={3} mono value={form.env} onChange={(env) => set({ env })} />
      {p.secretLike && <div className="notice">{p.secretLike}</div>}
      <Fold summary={rtText.levels} className="set-fold">
        <p className="set-note">{rtText.levelsHint}</p>
        <LevelsEditor levels={form.levels} onChange={(levels) => set({ levels })} />
      </Fold>
      <ErrorBox error={create.error} />
      <div className="set-form-foot">
        <div className="actions-row">
          <Button variant="primary" type="submit" disabled={create.isPending}>
            {create.isPending ? t.common.saving : rtText.localSubmit}
          </Button>
          <ButtonLink href={links.settings("runtimes")}>{t.common.cancel}</ButtonLink>
        </div>
        {tried && blocking.length > 0 && <div className="set-form-note set-err-text">{blocking.join("；")}</div>}
      </div>
    </form>
  );
}
