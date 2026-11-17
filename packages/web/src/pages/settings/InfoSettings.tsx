// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 信息搜集（m2-spec 4.3、4.6、8.2，#/settings/info）：模型、并发和各项上限、允许读的目录（只给总 Dot）、
// "联网信息搜集要我批准"、搜索来源（增删、填密钥、试搜）、远程 MCP 服务（登记、列出工具、逐个勾选）。
// 试搜的结果和 MCP 工具的说明来自外部：按纯文本显示，链接只认 http/https。
import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type {
  InfoSearchTestResponse,
  McpServerConfig,
  McpToolsResponse,
  ModelRef,
  SearchSourceConfig,
  Settings,
} from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FieldRow, FormRows, NumberRow, SwitchRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { ExternalLink, ExternalText } from "../../components/External.tsx";
import { Section } from "../../components/Layout.tsx";
import { Menu } from "../../components/Menu.tsx";
import { Tag } from "../../components/Status.tsx";
import { Empty, ErrorBox, Loading, prettyJson } from "../../components/ui.tsx";
import { splitLines } from "../../lib/format.ts";
import { searchSourceKind, t } from "../../i18n/zh.ts";
import {
  MCP_STATE_LABEL,
  emptyInfoModel,
  infoSettingsProblems,
  linesDraft,
  mergeMcpTools,
  newMcpServer,
  newSearchSource,
  mcpToolClaimsOf,
  savedSame,
  secretNameOk,
  toggleMcpTool,
} from "./infoSettings.ts";
import { INFO_LIMIT_GROUPS, settingsProblems } from "./settingsForm.ts";
import { GroupSections, SaveBar, useSettingsSection } from "./SettingFields.tsx";

type Info = Settings["info"];
const INFO_KEYS: readonly (keyof Settings)[] = ["info"];
const SOURCE_KINDS = Object.keys(searchSourceKind) as SearchSourceConfig["kind"][];

/** 就地写入密钥（服务端先加密再保存，写进去之后看不到值）。一行：名字在左，密码框和“保存密钥”在右。 */
function SecretInput({ name }: { name: string | null | undefined }) {
  const id = useId();
  const [value, setValue] = useState("");
  const [done, setDone] = useState(false);
  const put = useCommand((v: string) => commands.secretPut(name ?? "", v), {
    onSuccess: () => {
      setValue("");
      setDone(true);
    },
  });
  if (!name || !secretNameOk(name)) return null;
  return (
    <FieldRow label={t.settings.secretValue} hint={done ? t.common.saved : t.settings.secretValueHint} htmlFor={id} className="set-secret">
      <span className="set-inline-ctl">
        <input
          id={id}
          className="input set-text"
          type="password"
          autoComplete="new-password"
          placeholder={`写入密钥 ${name} 的值`}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setDone(false);
          }}
          onKeyDown={(e) => {
            // 在设置表单里：回车写密钥，不要提交整个设置表单。
            if (e.key !== "Enter") return;
            e.preventDefault();
            if (value && !put.isPending) put.mutate(value);
          }}
        />
        <Button size="sm" disabled={!value || put.isPending} onClick={() => put.mutate(value)}>
          保存密钥
        </Button>
      </span>
      {!!put.error && (
        <div className="set-row-err">
          <ErrorBox error={put.error} />
        </div>
      )}
    </FieldRow>
  );
}

function ModelEditor({ model, onChange }: { model: ModelRef | null; onChange: (m: ModelRef | null) => void }) {
  const [confirm, setConfirm] = useState(false);
  if (!model) {
    return (
      <Section title="模型">
        <FormRows>
          <FieldRow label="还没设信息搜集的模型" hint="Dot 发起信息搜集时会直接报错。" className="set-warn">
            <Button size="sm" onClick={() => onChange(emptyInfoModel())}>
              设置模型
            </Button>
          </FieldRow>
        </FormRows>
      </Section>
    );
  }
  const set = <K extends keyof ModelRef>(k: K, v: ModelRef[K]) => onChange({ ...model, [k]: v });
  const orNull = (s: string) => (s.trim() ? s.trim() : null);
  return (
    <Section
      title="模型"
      desc="信息搜集用单独的模型（可以选便宜的），任务登记时取这里的快照。花费计入发起它的 Dot 的日花费。"
      actions={
        <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>
          不设模型
        </Button>
      }
    >
      <FormRows>
        <TextRow label="供应商" mono value={model.provider} onChange={(v) => set("provider", v)} />
        <TextRow label="模型编号" mono value={model.modelId} onChange={(v) => set("modelId", v)} />
        <NumberRow
          label="上下文窗口"
          ariaLabel="上下文窗口（token）"
          hint="为空用模型目录里的值"
          unit="token"
          value={model.contextWindow}
          min={1}
          step={1}
          onChange={(v) => set("contextWindow", v)}
        />
        <TextRow label="推理强度" hint="可选" value={model.reasoning ?? ""} onChange={(v) => set("reasoning", orNull(v))} />
        <TextRow label="接口地址" hint="可选" mono value={model.baseUrl ?? ""} onChange={(v) => set("baseUrl", orNull(v))} />
        <TextRow label="密钥名" hint="可选" mono value={model.apiKeySecret ?? ""} onChange={(v) => set("apiKeySecret", orNull(v))} />
        <SecretInput name={model.apiKeySecret} />
      </FormRows>
      <ConfirmDialog
        open={confirm}
        title={t.settings.clearModelTitle}
        confirmLabel="确认不设"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          onChange(null);
        }}
      >
        <p>{t.settings.clearModelBody}</p>
      </ConfirmDialog>
    </Section>
  );
}

/** 试搜（POST /info/search-test）：会联网，按服务端已保存的设置找这个来源。 */
function SearchTest({ source, saved }: { source: SearchSourceConfig; saved: boolean }) {
  const { api } = useServices();
  const id = useId();
  const [query, setQuery] = useState("");
  const test = useMutation({
    mutationFn: () => api.post<InfoSearchTestResponse>("/info/search-test", { sourceId: source.id, query: query.trim() }),
  });
  return (
    <FieldRow label="试搜" hint={saved ? "会联网，按已经保存的设置搜" : "先保存设置再试搜"} htmlFor={id} className="set-wrap">
      <span className="set-inline-ctl">
        <input
          id={id}
          className="input set-text"
          placeholder="试搜的关键词"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            if (saved && query.trim() && !test.isPending) test.mutate();
          }}
        />
        <Button size="sm" disabled={!saved || !query.trim() || test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? "正在搜…" : "试搜"}
        </Button>
      </span>
      {(!!test.error || test.data) && (
        <div className="set-row-err">
          <ErrorBox error={test.error} />
          {test.data &&
            (test.data.hits.length === 0 ? (
              <Empty>没有结果</Empty>
            ) : (
              <ol className="set-hits">
                {test.data.hits.map((h, i) => (
                  <li key={i}>
                    <ExternalLink url={h.url}>{h.title || h.url}</ExternalLink>
                    <div className="muted">
                      <ExternalText text={h.snippet} />
                    </div>
                  </li>
                ))}
              </ol>
            ))}
        </div>
      )}
    </FieldRow>
  );
}

function SearchSourcesEditor({ list, saved, onChange }: { list: SearchSourceConfig[]; saved: SearchSourceConfig[]; onChange: (l: SearchSourceConfig[]) => void }) {
  const [kind, setKind] = useState<SearchSourceConfig["kind"]>("brave");
  const [removing, setRemoving] = useState<SearchSourceConfig | null>(null);
  const update = (i: number, patch: Partial<SearchSourceConfig>) => onChange(list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    const next = [...list];
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange(next);
  };
  return (
    <Section
      title="搜索来源"
      count={list.length}
      desc={
        <>
          默认用排在最前、启用了的来源，Dot 可以指定别的。一个都没启用时，信息搜集只能抓取已知网址。
          搜索词会发给这些来源（"发出去的内容"在信息搜集页逐条列出）。
        </>
      }
    >
      <div className="set-stack">
        {list.length === 0 && (
          <FormRows>
            <Empty>还没有搜索来源</Empty>
          </FormRows>
        )}
        {list.map((s, i) => (
          <FormRows key={s.id}>
            <div className="set-row set-card-head">
              <span className="set-card-title">{s.label || s.id}</span>
              <Tag>{searchSourceKind[s.kind]}</Tag>
              {s.kind === "model_native" && <Tag tone="warn">实验</Tag>}
              <span className="spacer" />
              <Menu
                size="sm"
                label={`${t.settings.more}：${s.label || s.id}`}
                items={[
                  { label: t.settings.moveUp, disabled: i === 0, onSelect: () => move(i, -1) },
                  { label: t.settings.moveDown, disabled: i === list.length - 1, onSelect: () => move(i, 1) },
                  "separator",
                  { label: t.common.remove, icon: "trash", danger: true, onSelect: () => setRemoving(s) },
                ]}
              />
            </div>
            <SwitchRow label={t.settings.enabled} checked={s.enabled} onChange={(v) => update(i, { enabled: v })} />
            <TextRow label="名字" value={s.label} onChange={(v) => update(i, { label: v })} />
            {(s.kind === "searxng" || s.kind === "deepseek" || s.baseUrl) && (
              <TextRow
                label="地址"
                hint={s.kind === "searxng" ? "要在 SearXNG 里开 json 输出" : s.kind === "deepseek" ? "可选，留空用 https://api.deepseek.com（填到域名为止，不带 /v1）" : "可选"}
                mono
                value={s.baseUrl ?? ""}
                onChange={(v) => update(i, { baseUrl: v.trim() || null })}
              />
            )}
            {s.kind !== "model_native" && (
              <TextRow
                label="密钥名"
                hint={s.kind === "searxng" ? "可选" : "密钥存进密钥库，这里填名字"}
                mono
                value={s.apiKeySecret ?? ""}
                onChange={(v) => update(i, { apiKeySecret: v.trim() || null })}
              />
            )}
            <SecretInput name={s.apiKeySecret} />
            {s.kind === "model_native" && (
              <div className="set-row set-row-note">
                <div className="notice">
                  用信息搜集模型自带的搜索：单独发一次模型请求，计入请求次数和花费。能不能拿到引用的网址还在验证，默认不启用。
                </div>
              </div>
            )}
            {s.kind === "deepseek" && (
              <div className="set-row set-row-note">
                <div className="notice">
                  DeepSeek 的搜索接口，按次计费（有结果的每次约 0.00075 美元）。这笔钱不计入信息搜集的花费和 Dot 的日花费上限；搜索词最多 128 字。
                </div>
              </div>
            )}
            <SearchTest source={s} saved={savedSame(saved, s)} />
          </FormRows>
        ))}
        <div className="actions-row">
          <select className="filter" value={kind} onChange={(e) => setKind(e.target.value as SearchSourceConfig["kind"])} aria-label="来源种类">
            {SOURCE_KINDS.map((k) => (
              <option key={k} value={k}>
                {searchSourceKind[k]}
                {k === "model_native" ? "（实验）" : ""}
              </option>
            ))}
          </select>
          <Button icon="plus" onClick={() => onChange([...list, newSearchSource(kind)])}>
            加一个来源
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={removing !== null}
        title={t.settings.removeSourceTitle(removing?.label || removing?.id || "")}
        confirmLabel={t.common.remove}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) onChange(list.filter((x) => x.id !== removing.id));
          setRemoving(null);
        }}
      >
        <p>{t.settings.removeListBody}</p>
      </ConfirmDialog>
    </Section>
  );
}

/**
 * 工具自己报的标题和提示（对方自称，只给你参考）："不是只读""可能删改已有的东西"这类会改东西的说法标醒目。
 * 对方没报的不显示，也不按 MCP 规范的默认值补。
 */
export function McpToolClaimsView({ tool }: { tool: unknown }) {
  const claims = mcpToolClaimsOf(tool);
  if (!claims) return null;
  return (
    <div className="small muted">
      对方自称：{claims.title && <span className="msg-text">{claims.title}</span>}
      {claims.hints.map((h) => (
        <span key={h.text} className={h.caution ? "tag warn" : "tag"} style={{ marginLeft: 4 }}>
          {h.text}
        </span>
      ))}
    </div>
  );
}

/** 列出工具（POST /info/mcp-servers/:id/tools），逐个勾选。 */
function McpTools({ server, saved, onChange }: { server: McpServerConfig; saved: boolean; onChange: (m: McpServerConfig) => void }) {
  const { api } = useServices();
  const list = useMutation({
    mutationFn: () => api.post<McpToolsResponse>(`/info/mcp-servers/${encodeURIComponent(server.id)}/tools`),
  });
  const rows = mergeMcpTools(server.allowedTools, list.data?.tools ?? null);
  return (
    <FieldRow
      label="工具"
      hint={saved ? undefined : "先保存设置再列出工具"}
      stacked
      className="set-tools"
    >
      <div className="set-stack">
        <div className="actions-row">
          <Button size="sm" disabled={!saved || list.isPending} onClick={() => list.mutate()}>
            {list.isPending ? "正在连接…" : "列出工具"}
          </Button>
        </div>
        <ErrorBox error={list.error} />
        <div className="notice danger">
          <strong>勾选即表示你确认它没有副作用；勾选的工具能把参数发给对方。</strong>
          工具自己报的标题和"只读""会访问外部"这类提示是对方的说法，只给你参考。说明或参数格式变了的工具不再提供，要你重新确认。
        </div>
        {rows.length === 0 ? (
          <Empty>{list.data ? "这个服务没有列出工具" : "还没有勾选的工具。点\"列出工具\"看它提供什么"}</Empty>
        ) : (
          <table className="grid set-tools-table">
            <thead>
              <tr>
                <th>允许</th>
                <th>工具</th>
                <th>说明（来自对方）</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const tool = r.listed ?? r.confirmed;
                const checked = r.state === "allowed";
                return (
                  <tr key={r.name}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`允许 ${r.name}`}
                        checked={checked}
                        disabled={r.state === "missing" && !checked}
                        onChange={(e) => onChange({ ...server, allowedTools: toggleMcpTool(server.allowedTools, r, e.target.checked) })}
                      />
                    </td>
                    <td>
                      <code>{r.name}</code>
                      <McpToolClaimsView tool={r.listed} />
                    </td>
                    <td className="ext-cell">
                      <ExternalText text={tool?.description} block />
                      {tool && (
                        <details className="fold">
                          <summary>参数格式</summary>
                          <pre className="ext-block small">{prettyJson(tool.inputSchema)}</pre>
                        </details>
                      )}
                      {r.state === "changed" && r.confirmed && (
                        <details className="fold">
                          <summary>你当初确认的说明</summary>
                          <ExternalText text={r.confirmed.description} block />
                        </details>
                      )}
                    </td>
                    <td>
                      <span className={r.state === "changed" ? "tag warn" : r.state === "missing" ? "tag" : "muted small"}>{MCP_STATE_LABEL[r.state]}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </FieldRow>
  );
}

function McpServersEditor({ list, saved, onChange }: { list: McpServerConfig[]; saved: McpServerConfig[]; onChange: (l: McpServerConfig[]) => void }) {
  const [removing, setRemoving] = useState<McpServerConfig | null>(null);
  const update = (i: number, next: McpServerConfig) => onChange(list.map((m, j) => (j === i ? next : m)));
  return (
    <Section
      title="远程 MCP 服务"
      count={list.length}
      desc="只接远程服务（Streamable HTTP），只在联网的信息搜集里提供。每个任务开始时重新列一遍工具，变了的这次不提供并通知你。"
    >
      <div className="set-stack">
        {list.length === 0 && (
          <FormRows>
            <Empty>还没有登记 MCP 服务</Empty>
          </FormRows>
        )}
        {list.map((m, i) => (
          <FormRows key={m.id}>
            <div className="set-row set-card-head">
              <span className="set-card-title">{m.label || m.id}</span>
              <span className="muted small">{m.allowedTools.length} 个勾选的工具</span>
              <span className="spacer" />
              <Menu
                size="sm"
                label={`${t.settings.more}：${m.label || m.id}`}
                items={[{ label: t.common.remove, icon: "trash", danger: true, onSelect: () => setRemoving(m) }]}
              />
            </div>
            <SwitchRow label={t.settings.enabled} checked={m.enabled} onChange={(v) => update(i, { ...m, enabled: v })} />
            <TextRow label="名字" value={m.label} onChange={(v) => update(i, { ...m, label: v })} />
            <TextRow label="地址" hint="http:// 或 https://" mono wide value={m.url} onChange={(v) => update(i, { ...m, url: v.trim() })} />
            <TextRow label="令牌的密钥名" hint="可选，令牌存进密钥库" mono value={m.tokenSecret ?? ""} onChange={(v) => update(i, { ...m, tokenSecret: v.trim() || null })} />
            <SecretInput name={m.tokenSecret} />
            <McpTools server={m} saved={savedSame(saved, { ...m, allowedTools: saved.find((x) => x.id === m.id)?.allowedTools ?? [] })} onChange={(next) => update(i, next)} />
          </FormRows>
        ))}
        <div className="actions-row">
          <Button icon="plus" onClick={() => onChange([...list, newMcpServer()])}>
            登记一个服务
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={removing !== null}
        title={t.settings.removeMcpTitle(removing?.label || removing?.id || "")}
        confirmLabel={t.common.remove}
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          if (removing) onChange(list.filter((x) => x.id !== removing.id));
          setRemoving(null);
        }}
      >
        <p>{t.settings.removeListBody}</p>
      </ConfirmDialog>
    </Section>
  );
}

/** 允许读的目录：输入框里留着你打的原文（不然每打一个回车就被拆掉），改动时再拆成列表。 */
function AllowedDirsArea({ value, onChange }: { value: readonly string[]; onChange: (v: string[]) => void }) {
  const [raw, setRaw] = useState(() => value.join("\n"));
  return (
    <TextAreaRow
      label="目录"
      hint="一行一个绝对路径。只给总 Dot 的本地信息搜集用；专业 Dot 只能读它绑定的项目的工作区。.git、.env、密钥文件这些一律不读"
      rows={3}
      mono
      value={linesDraft(raw, value)}
      onChange={(v) => {
        setRaw(v);
        onChange(splitLines(v));
      }}
    />
  );
}

export function InfoSettings() {
  const section = useSettingsSection(INFO_KEYS);
  const { settings, server, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form || !server) return <Loading />;
  const info = form.info;
  const setInfo = (p: Partial<Info>) => setForm({ ...form, info: { ...info, ...p } });
  const problems = [...settingsProblems(form, INFO_LIMIT_GROUPS), ...infoSettingsProblems(info)];
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problems.length && Object.keys(patch).length) section.save.mutate(patch);
      }}
    >
      <div className="notice set-lead">
        走代理时抓取的内网防护是尽力而为：配了代理（HTTPS_PROXY / HTTP_PROXY）时，平台先自己解析网址、检查不是本机和内网地址，
        再让代理连到检查过的 IP；但会按 SNI 或 Host 重新解析的代理（比如 xray、v2ray 开了 destOverride）会自己决定实际连哪里，
        平台的检查就管不住了。只用你信得过的代理。只支持 http:// 的代理，socks 等别的协议会报错，不会悄悄直连。
      </div>
      <ModelEditor model={info.model} onChange={(m) => setInfo({ model: m })} />
      <GroupSections groups={INFO_LIMIT_GROUPS} form={form} setForm={setForm} />
      <Section title="联网">
        <div className="set-stack">
          <FormRows>
            <SwitchRow
              label="联网信息搜集要我批准"
              hint="打开后，Dot 每次联网搜集都先在收件箱里等你批准，你能看到问题全文和要用的来源"
              checked={info.webRequiresApproval}
              onChange={(v) => setInfo({ webRequiresApproval: v })}
            />
          </FormRows>
          <div className="notice">
            联网信息搜集是 Dot 唯一不用批准就能出网的通道：Dot 能把本地读到的内容、Agent 的汇报、你的消息写进问题，
            作为搜索词或网址发出去。平台只能减轻（问题限字数、先脱敏和扫描、外发内容全部记日志并在信息搜集页单列），挡不住。
          </div>
        </div>
      </Section>
      <Section title="允许读的目录">
        <FormRows>
          <AllowedDirsArea value={info.allowedDirs} onChange={(v) => setInfo({ allowedDirs: v })} />
        </FormRows>
      </Section>
      <SearchSourcesEditor list={info.searchSources} saved={server.info.searchSources} onChange={(l) => setInfo({ searchSources: l })} />
      <McpServersEditor list={info.mcpServers} saved={server.info.mcpServers} onChange={(l) => setInfo({ mcpServers: l })} />
      <SaveBar section={section} problems={problems} groups={INFO_LIMIT_GROUPS} />
    </form>
  );
}
