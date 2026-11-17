// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 供应商和密钥。密钥只能写入和删除，没有读取接口，网页上也从不显示值（D-72）。
import { useEffect, useState } from "react";
import type { ProviderConfig } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDots, useSettings } from "../../api/queries.ts";
import { Button, IconButton } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FormRows, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { Menu } from "../../components/Menu.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { t } from "../../i18n/zh.ts";
import { SaveFooter } from "./SettingFields.tsx";

const EMPTY_PROVIDER: ProviderConfig = { provider: "", label: "", baseUrl: null, apiKeySecret: null };

function ProvidersEditor() {
  const settings = useSettings();
  const [rows, setRows] = useState<ProviderConfig[] | null>(null);
  const [saved, setSaved] = useState(false);
  const server = settings.data?.providers;
  const dirty = !!rows && !!server && JSON.stringify(rows) !== JSON.stringify(server);
  useEffect(() => {
    if (server && !dirty) setRows(server);
  }, [server]);
  const save = useCommand((providers: ProviderConfig[]) => commands.settingsUpdate({ providers }), {
    invalidate: () => [qk.settings()],
    onSuccess: () => setSaved(true),
  });
  if (settings.isPending || !rows) return settings.error ? <ErrorBox error={settings.error} /> : <Loading />;
  const edit = (next: ProviderConfig[]) => {
    setSaved(false);
    setRows(next);
  };
  const set = (i: number, patch: Partial<ProviderConfig>) => edit(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const invalid = rows.some((r) => !r.provider.trim() || !r.label.trim());
  // 按行数：改过、加上、删掉的供应商各算一项
  let changes = 0;
  for (let i = 0; i < Math.max(rows.length, server?.length ?? 0); i++) if (JSON.stringify(rows[i]) !== JSON.stringify(server?.[i])) changes++;
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !invalid && !save.isPending) save.mutate(rows);
      }}
    >
      <Section
        title="模型供应商"
        count={rows.length}
        desc="pi-ai 的供应商名（anthropic、openai、deepseek、ollama……），可以配自定义的 OpenAI 兼容地址和要用的密钥名。Dot 的模型配置里没填地址和密钥时，用这里的。"
        actions={
          <Button size="sm" icon="plus" onClick={() => edit([...rows, { ...EMPTY_PROVIDER }])}>
            添加供应商
          </Button>
        }
      >
        <FormRows>
          {rows.length === 0 ? (
            <Empty>还没有配置供应商</Empty>
          ) : (
            <table className="set-table">
              <thead>
                <tr>
                  <th>供应商名</th>
                  <th>显示名</th>
                  <th>接口地址</th>
                  <th>密钥名</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td><input className="input mono" value={r.provider} onChange={(e) => set(i, { provider: e.target.value })} aria-label="供应商名" /></td>
                    <td><input className="input" value={r.label} onChange={(e) => set(i, { label: e.target.value })} aria-label="显示名" /></td>
                    <td><input className="input mono" value={r.baseUrl ?? ""} placeholder="默认" onChange={(e) => set(i, { baseUrl: e.target.value.trim() || null })} aria-label="接口地址" /></td>
                    <td><input className="input mono" value={r.apiKeySecret ?? ""} placeholder="用环境变量" onChange={(e) => set(i, { apiKeySecret: e.target.value.trim() || null })} aria-label="密钥名" /></td>
                    <td className="actions">
                      <IconButton icon="trash" size="sm" label={`${t.common.remove} ${r.label || r.provider || ""}`.trim()} onClick={() => edit(rows.filter((_, j) => j !== i))} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </FormRows>
      </Section>
      <SaveFooter
        dirty={dirty}
        changes={changes}
        problems={dirty && invalid ? ["供应商名和显示名都要填"] : []}
        pending={save.isPending}
        saved={saved}
        error={save.error}
        onReset={() => {
          setSaved(false);
          setRows(server ?? []);
        }}
      />
    </form>
  );
}

function SecretsEditor() {
  const settings = useSettings();
  const dots = useDots();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const put = useCommand((v: { name: string; value: string }) => commands.secretPut(v.name, v.value), {
    onSuccess: (_res, v) => {
      setValue("");
      setDone(`已保存密钥 ${v.name}`);
    },
  });
  const del = useCommand((n: string) => commands.secretDelete(n), { onSuccess: (_res, n) => setDone(`已删除密钥 ${n}`) });
  // 被引用的密钥名（值本身读不到）。
  const refs = new Map<string, string[]>();
  for (const p of settings.data?.providers ?? []) if (p.apiKeySecret) refs.set(p.apiKeySecret, [...(refs.get(p.apiKeySecret) ?? []), `供应商 ${p.label}`]);
  for (const d of dots.data?.items ?? []) if (d.model.apiKeySecret) refs.set(d.model.apiKeySecret, [...(refs.get(d.model.apiKeySecret) ?? []), `Dot ${d.name}`]);
  const validName = /^[^\s/]{1,128}$/.test(name);
  return (
    <Section title="密钥" desc="密钥加密保存在本机，只能写入、替换和删除；写进去之后网页上看不到它的值。">
      <div className="set-stack">
        {refs.size > 0 && (
          <FormRows>
            <div className="set-row set-row-head">
              <div className="lab">被引用的密钥名</div>
              <div className="set-row-meta">谁在用</div>
              <span className="set-menu-slot" />
            </div>
            {[...refs].map(([n, users]) => (
              <div className="set-row" key={n}>
                <div className="lab">
                  <code className="h">{n}</code>
                </div>
                <div className="set-row-meta">{users.join("、")}</div>
                <Menu
                  label={`${t.settings.more}：${n}`}
                  size="sm"
                  items={[
                    {
                      label: "写入新值",
                      icon: "edit",
                      onSelect: () => {
                        setName(n);
                        setDone(null);
                      },
                    },
                    "separator",
                    { label: t.common.remove, icon: "trash", danger: true, onSelect: () => setRemoving(n) },
                  ]}
                />
              </div>
            ))}
          </FormRows>
        )}
        <form
          className="set-stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (validName && value) put.mutate({ name, value });
          }}
        >
          <FormRows>
            <TextRow label="密钥名" hint="不能有空格和斜杠" mono value={name} onChange={(v) => { setName(v); setDone(null); }} />
            <TextRow label="值" type="password" autoComplete="new-password" value={value} onChange={(v) => { setValue(v); setDone(null); }} />
          </FormRows>
          <ErrorBox error={put.error ?? del.error} />
          <div className="actions-row">
            <Button variant="primary" type="submit" disabled={!validName || !value || put.isPending}>
              {put.isPending ? t.common.saving : "保存密钥"}
            </Button>
            <Button disabled={!validName || del.isPending} onClick={() => setRemoving(name)}>
              按名字删除
            </Button>
            {done && <span className="muted small">{done}</span>}
          </div>
        </form>
      </div>
      <ConfirmDialog
        open={removing !== null}
        title={t.settings.removeSecretTitle(removing ?? "")}
        confirmLabel={t.common.remove}
        pending={del.isPending}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) del.mutate(removing);
          setRemoving(null);
        }}
      >
        <p>{t.settings.removeSecretBody}</p>
      </ConfirmDialog>
    </Section>
  );
}

export function ProvidersSecrets() {
  return (
    <>
      <ProvidersEditor />
      <SecretsEditor />
    </>
  );
}
