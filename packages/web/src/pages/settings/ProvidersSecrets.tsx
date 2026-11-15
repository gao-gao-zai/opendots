// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 供应商和密钥。密钥只能写入和删除，没有读取接口，网页上也从不显示值（D-72）。
import { useEffect, useState } from "react";
import type { ProviderConfig } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDots, useSettings } from "../../api/queries.ts";
import { TextField } from "../../components/fields.tsx";
import { ConfirmButton, Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { t } from "../../i18n/zh.ts";

const EMPTY_PROVIDER: ProviderConfig = { provider: "", label: "", baseUrl: null, apiKeySecret: null };

function ProvidersEditor() {
  const settings = useSettings();
  const [rows, setRows] = useState<ProviderConfig[] | null>(null);
  const server = settings.data?.providers;
  const dirty = !!rows && !!server && JSON.stringify(rows) !== JSON.stringify(server);
  useEffect(() => {
    if (server && !dirty) setRows(server);
  }, [server]);
  const save = useCommand((providers: ProviderConfig[]) => commands.settingsUpdate({ providers }), {
    invalidate: () => [qk.settings()],
  });
  if (settings.isPending || !rows) return settings.error ? <ErrorBox error={settings.error} /> : <Loading />;
  const set = (i: number, patch: Partial<ProviderConfig>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const invalid = rows.some((r) => !r.provider.trim() || !r.label.trim());
  return (
    <div className="section">
      <h2>模型供应商</h2>
      <p className="muted small">pi-ai 的供应商名（anthropic、openai、deepseek、ollama……），可以配自定义的 OpenAI 兼容地址和要用的密钥名。Dot 的模型配置里没填地址和密钥时，用这里的。</p>
      {rows.length === 0 ? (
        <Empty>还没有配置供应商</Empty>
      ) : (
        <table className="grid">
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
                <td><input value={r.provider} onChange={(e) => set(i, { provider: e.target.value })} aria-label="供应商名" /></td>
                <td><input value={r.label} onChange={(e) => set(i, { label: e.target.value })} aria-label="显示名" /></td>
                <td><input value={r.baseUrl ?? ""} placeholder="默认" onChange={(e) => set(i, { baseUrl: e.target.value.trim() || null })} aria-label="接口地址" /></td>
                <td><input value={r.apiKeySecret ?? ""} placeholder="用环境变量" onChange={(e) => set(i, { apiKeySecret: e.target.value.trim() || null })} aria-label="密钥名" /></td>
                <td className="actions">
                  <button type="button" className="small" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                    {t.common.remove}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <ErrorBox error={save.error} />
      <div className="actions-row" style={{ marginTop: 8 }}>
        <button type="button" onClick={() => setRows([...rows, { ...EMPTY_PROVIDER }])}>添加供应商</button>
        <button type="button" className="primary" disabled={!dirty || invalid || save.isPending} onClick={() => save.mutate(rows)}>
          {save.isPending ? t.common.saving : t.common.save}
        </button>
        {dirty && <button type="button" onClick={() => setRows(server ?? [])}>放弃改动</button>}
        {invalid && <span className="muted small">供应商名和显示名都要填</span>}
      </div>
    </div>
  );
}

function SecretsEditor() {
  const settings = useSettings();
  const dots = useDots();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [done, setDone] = useState<string | null>(null);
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
    <div className="section">
      <h2>密钥</h2>
      <p className="muted small">密钥加密保存在本机，只能写入、替换和删除；写进去之后网页上看不到它的值。</p>
      {refs.size > 0 && (
        <table className="grid" style={{ marginBottom: 10 }}>
          <thead>
            <tr>
              <th>被引用的密钥名</th>
              <th>谁在用</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {[...refs].map(([n, users]) => (
              <tr key={n}>
                <td><code>{n}</code></td>
                <td className="muted">{users.join("、")}</td>
                <td className="actions">
                  <button type="button" className="small" onClick={() => setName(n)}>写入新值</button>{" "}
                  <ConfirmButton className="small" confirmText="确认删除" disabled={del.isPending} onConfirm={() => del.mutate(n)}>
                    {t.common.remove}
                  </ConfirmButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (validName && value) put.mutate({ name, value });
        }}
      >
        <div className="form-row">
          <TextField label="密钥名" hint="不能有空格和斜杠" value={name} onChange={(v) => { setName(v); setDone(null); }} />
          <TextField label="值" type="password" autoComplete="new-password" value={value} onChange={(v) => { setValue(v); setDone(null); }} />
        </div>
        <ErrorBox error={put.error ?? del.error} />
        <div className="actions-row">
          <button type="submit" className="primary" disabled={!validName || !value || put.isPending}>
            {put.isPending ? t.common.saving : "保存密钥"}
          </button>
          <ConfirmButton disabled={!validName || del.isPending} confirmText={`确认删除 ${name}`} onConfirm={() => del.mutate(name)}>
            按名字删除
          </ConfirmButton>
          {done && <span className="muted small">{done}</span>}
        </div>
      </form>
    </div>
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
