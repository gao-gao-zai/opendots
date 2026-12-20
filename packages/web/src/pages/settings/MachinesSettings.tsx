// SPDX-License-Identifier: GPL-3.0-or-later
import { GoalButton } from "../work-orders/GoalButton.tsx";
// 设置 → 机器（m7-spec 13.1）：登记的 SSH 服务器。上面一组机器（点一个在下面看它），下面是选中机器的状态、指纹和身份的确认卡、
// 没确认清掉的进程、检测表、机器设置和按钮。纯逻辑（叫法、核对、按钮能不能点、确认文字）在 machines.ts。
// 机器的命令只有你在网页上能发（D-352）：管理员令牌、Dot 都发不了。
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { MachineCheckRow, MachineView } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useMachines } from "../../api/machines.ts";
import { useSettings, useSystem } from "../../api/queries.ts";
import { useRuntimes } from "../../api/runtimes.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ExternalLink } from "../../components/External.tsx";
import { FormRows, NumberRow, PickRow, SwitchRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Row, Rows, Section } from "../../components/Layout.tsx";
import { AgentLink } from "../../components/links.tsx";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { ErrorBox, Loading, Time } from "../../components/ui.tsx";
import { copyText } from "../../lib/clipboard.ts";
import { links, navigate } from "../../lib/router.ts";
import {
  CHECK_ITEM_LABEL,
  CHECK_STATUS_LABEL,
  HOST_KEY_CHECK_COMMAND,
  PATH_KEYS,
  PROXY_KEYS,
  addFormIssues,
  attentionOf,
  categoryText,
  checkKind,
  connectBlocker,
  deleteBlocker,
  disconnectBlocker,
  hasIssue,
  installSdkBlocker,
  linkKind,
  linkText,
  machinesText as T,
  portValue,
  refreshBlocker,
  remoteCleanup,
  settingsFormOf,
  settingsIssues,
  sshProgramProblem,
  unconfirmedBadge,
  unconfirmedSummary,
  updateBodyOf,
  type MachineAddForm,
  type MachineSettingsForm,
} from "./machines.ts";
import { AutoTextRow, useSavedFlash } from "./RuntimeCard.tsx";
import { SaveFooter } from "./SettingFields.tsx";

const invalidate = () => [qk.machines(), qk.runtimes()];

function Note({ children, danger }: { children: ReactNode; danger?: boolean }) {
  return <div className={`notice${danger ? " danger" : ""}`}>{children}</div>;
}

/** 一条要你复制到服务器上跑的命令，带复制按钮。 */
export function CopyCommand({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const h = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(h);
  }, [copied]);
  return (
    <div className="tok-cmd">
      <code className="cmd">{text}</code>
      <Button size="sm" viewOnly icon={copied ? "check" : undefined} onClick={() => void copyText(text).then(setCopied)}>
        {copied ? T.copied : T.copy}
      </Button>
    </div>
  );
}

// ---------- 添加（2.1） ----------

function createdMachineId(result: unknown): string | null {
  const r = result as { machineId?: unknown } | null | undefined;
  return r && typeof r.machineId === "string" ? r.machineId : null;
}

function MachineAdd({ machines }: { machines: readonly MachineView[] }) {
  const runtimes = useRuntimes();
  const [form, setForm] = useState<MachineAddForm>({ name: "", sshAlias: "", port: "", singleUserAck: false });
  const [tried, setTried] = useState(false);
  const issues = addFormIssues(form, machines, runtimes.data?.items ?? []);
  const set = <K extends keyof MachineAddForm>(k: K) => (v: MachineAddForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const create = useCommand(
    () => commands.machineCreate({ name: form.name.trim(), sshAlias: form.sshAlias.trim(), port: portValue(form.port), singleUserAck: true }),
    { invalidate, onSuccess: (res) => navigate(links.settings("machines", createdMachineId(res.result))) },
  );
  // 名字撞上已有条目名、重名当场提示（13.1）；别的等点了"添加"再标出来
  const show = (k: keyof typeof issues) => (k === "name" && form.name.trim() !== "" ? issues.name : tried ? issues[k] : null);
  return (
    <form
      className="form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if (!hasIssue(issues)) create.mutate();
      }}
    >
      <Section title={T.addTitle} desc={T.addNext}>
        <div className="set-stack">
          <FormRows>
            <TextRow label={T.name} hint={T.nameHint} mono value={form.name} onChange={set("name")} placeholder="gpu1" maxLength={32} error={show("name")} />
            <TextRow label={T.sshAlias} hint={T.sshAliasHint} mono value={form.sshAlias} onChange={set("sshAlias")} placeholder="gpu1 或 me@10.0.0.5" error={show("sshAlias")} />
            <TextRow label={T.port} hint={T.portHint} mono value={form.port} onChange={set("port")} placeholder="22" error={show("port")} />
            <PickRow label={T.singleUser} hint={T.singleUserWhy} checked={form.singleUserAck} onChange={set("singleUserAck")} />
          </FormRows>
          {tried && issues.singleUserAck && <Note danger>{issues.singleUserAck}</Note>}
          <ErrorBox error={create.error} />
          <div className="actions-row">
            <Button variant="primary" type="submit" disabled={create.isPending || !form.singleUserAck}>
              {T.addSubmit}
            </Button>
          </div>
        </div>
      </Section>
    </form>
  );
}

// ---------- 指纹（2.2）和身份（3.5） ----------

function HostKeyCard({ m }: { m: MachineView }) {
  const confirm = useCommand(() => commands.machineConfirmHostKey(m.id, m.pendingHostKeys ?? []), { invalidate });
  const refetch = useCommand(() => commands.machineConnect(m.id), { invalidate });
  if (m.pendingHostKeys === null) {
    if (m.hostKeys.length > 0) return null;
    // 还没拿到指纹：正在拿，或者上次没拿到（原因在 link.reason），点了重新去拿
    return (
      <Section title={T.hostKeyTitle}>
        {m.activity.probe === "host_key" ? (
          <p className="muted">{T.hostKeyFetching}</p>
        ) : (
          <div className="set-stack">
            {m.link.reason && <Note danger>{m.link.reason}</Note>}
            <ErrorBox error={refetch.error} />
            <div className="actions-row">
              <Button size="sm" disabled={refetch.isPending || !m.enabled} onClick={() => refetch.mutate()}>
                {T.hostKeyRefetch}
              </Button>
            </div>
          </div>
        )}
      </Section>
    );
  }
  const changed = m.hostKeys.length > 0;
  return (
    <Section title={changed ? T.hostKeyChangedTitle : T.hostKeyTitle}>
      <div className="set-stack">
        {changed && <Note danger>{T.hostKeyChangedDesc}</Note>}
        <p>{T.hostKeyDesc}</p>
        <CopyCommand text={HOST_KEY_CHECK_COMMAND} />
        <table className="grid">
          <thead>
            <tr>
              {changed && <th>{T.hostKeyOld}</th>}
              <th>{T.hostKeyNew}</th>
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: Math.max(m.pendingHostKeys.length, changed ? m.hostKeys.length : 0) }, (_, i) => (
              <tr key={i}>
                {changed && <td className="mono">{m.hostKeys[i] ?? ""}</td>}
                <td className="mono">{m.pendingHostKeys![i] ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <ErrorBox error={confirm.error} />
        <div className="actions-row">
          <Button variant="primary" disabled={confirm.isPending} onClick={() => confirm.mutate()}>
            {T.hostKeyConfirm}
          </Button>
        </div>
      </div>
    </Section>
  );
}

function IdentityCard({ m }: { m: MachineView }) {
  const pending = m.pendingIdentity;
  const confirm = useCommand(() => commands.machineConfirmIdentity(m.id, pending!), { invalidate });
  if (pending === null) return null;
  return (
    <Section title={T.identityTitle}>
      <div className="set-stack">
        <Note danger>{T.identityDesc}</Note>
        <table className="grid">
          <thead>
            <tr>
              <th />
              <th>{T.identityOld}</th>
              <th>{T.identityNew}</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>machine-id 哈希</td>
              <td className="mono">{m.identity?.machineIdHash ?? "—"}</td>
              <td className="mono">{pending.machineIdHash}</td>
            </tr>
            <tr>
              <td>uid</td>
              <td className="mono">{m.identity?.uid ?? "—"}</td>
              <td className="mono">{pending.uid}</td>
            </tr>
          </tbody>
        </table>
        <ErrorBox error={confirm.error} />
        <div className="actions-row">
          <Button variant="primary" disabled={confirm.isPending} onClick={() => confirm.mutate()}>
            {T.identityConfirm}
          </Button>
        </div>
      </div>
    </Section>
  );
}

// ---------- 检测表（2.3） ----------

function CheckHint({ row }: { row: MachineCheckRow }) {
  const h = row.hint;
  if (!h) return null;
  return (
    <div className="set-stack">
      {h.command ? <CopyCommand text={h.command} /> : <span className="muted small">{T.unverified}</span>}
      {h.note && <span className="muted small">{h.note}</span>}
      <span className="small">
        <ExternalLink url={h.docUrl}>{T.docs}</ExternalLink>
      </span>
    </div>
  );
}

function ChecksTable({ m }: { m: MachineView }) {
  const refresh = useCommand(() => commands.machineRefresh(m.id), { invalidate });
  const blocker = refreshBlocker(m);
  return (
    <Section
      title={T.checksTitle}
      desc={T.checksDesc}
      actions={
        <Button size="sm" disabled={!!blocker || refresh.isPending} title={blocker ?? undefined} onClick={() => refresh.mutate()}>
          {m.activity.probe === "facts" ? T.refreshing : T.refresh}
        </Button>
      }
    >
      <ErrorBox error={refresh.error} />
      {m.checks === null ? (
        <p className="muted">{T.checksNone}</p>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th />
              <th>{T.checksRequired}</th>
              <th>{T.checksResult}</th>
            </tr>
          </thead>
          <tbody>
            {m.checks.map((row) => (
              <tr key={row.item}>
                <td>{CHECK_ITEM_LABEL[row.item] ?? row.item}</td>
                <td>{row.required}</td>
                <td>
                  <div className="set-stack">
                    <span>
                      <StatusDot kind={checkKind(row.status)} label={CHECK_STATUS_LABEL[row.status]} />
                      <span className="set-sep">·</span>
                      <span>{row.detail}</span>
                    </span>
                    <CheckHint row={row} />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="set-note">
        {T.login}
        {T.ccSwitch}
        <ExternalLink url={T.ccSwitchUrl}>CC Switch</ExternalLink>
      </p>
    </Section>
  );
}

// ---------- 没确认清掉的进程（2.6 第 4 条、4.5） ----------

function UnconfirmedSection({ m }: { m: MachineView }) {
  const [asking, setAsking] = useState(false);
  // 带上你确认时看到的那几个编号（4.5）：打开确认框时定下来，之后列表变了也不跟着变
  const [ids, setIds] = useState<string[]>([]);
  const abandon = useCommand(() => commands.machineAbandonProcesses(m.id, ids), { invalidate, onSuccess: () => setAsking(false) });
  if (m.unconfirmed.length === 0) return null;
  return (
    <Section
      title={unconfirmedBadge(m)}
      actions={
        <Button
          size="sm"
          variant="danger"
          onClick={() => {
            abandon.reset();
            setIds(m.unconfirmed.map((p) => p.id));
            setAsking(true);
          }}
        >
          {T.abandon}
        </Button>
      }
    >
      <FormRows>
        {m.unconfirmed.map((p) => (
          <div className="set-row set-item" key={p.id}>
            <div className="lab">
              <div className="h">{p.agentId ? <AgentLink agentId={p.agentId} /> : <span className="mono">{p.id}</span>}</div>
              <div className="d">
                {categoryText(p.category)}
                <span className="set-sep">·</span>
                <Time iso={p.updatedAt} />
              </div>
            </div>
          </div>
        ))}
      </FormRows>
      <ConfirmDialog
        open={asking}
        title={T.abandonTitle}
        confirmLabel={T.abandonConfirm}
        pending={abandon.isPending}
        error={abandon.error}
        onCancel={() => setAsking(false)}
        onConfirm={() => abandon.mutate()}
      >
        <p>{unconfirmedSummary(m.unconfirmed.filter((p) => ids.includes(p.id)))}</p>
        <p>{T.abandonRisk}</p>
        <p className="muted small">{T.abandonNote}</p>
      </ConfirmDialog>
    </Section>
  );
}

// ---------- 机器设置 ----------

function MachineSettingsEditor({ m }: { m: MachineView }) {
  const [form, setForm] = useState<MachineSettingsForm>(() => settingsFormOf(m));
  const [saved, setSaved] = useState<string | null>(null);
  const issues = settingsIssues(form);
  const body = updateBodyOf(m, form);
  const changes = Object.keys(body).length + (body.settings ? Object.keys(body.settings).length - 1 : 0);
  const save = useCommand(() => commands.machineUpdate(m.id, body), {
    invalidate,
    onSuccess: (res) => setSaved((res.result as { appliesOnReconnect?: unknown } | null)?.appliesOnReconnect === true ? T.appliesOnReconnect : T.saved),
  });
  const edit = (f: (x: MachineSettingsForm) => MachineSettingsForm) => {
    setSaved(null);
    setForm(f);
  };
  const issueOf = (field: string) => issues.find((i) => i.field === field)?.message;
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (changes > 0 && issues.length === 0) save.mutate();
      }}
    >
      <Section title={T.settingsTitle}>
        <FormRows>
          <SwitchRow label={T.enabled} hint={T.enabledHint} checked={form.enabled} onChange={(v) => edit((f) => ({ ...f, enabled: v }))} />
          <TextRow label={T.sshAlias} hint={T.sshAliasHint} mono value={form.sshAlias} onChange={(v) => edit((f) => ({ ...f, sshAlias: v }))} error={issueOf("sshAlias")} />
          <TextRow label={T.port} hint={T.portHint} mono value={form.port} onChange={(v) => edit((f) => ({ ...f, port: v }))} placeholder="22" error={issueOf("port")} />
        </FormRows>
        <fieldset className="set-fieldset">
          <legend>{T.paths}</legend>
          <p className="set-note">{T.pathsHint}</p>
          <FormRows>
            {PATH_KEYS.map((k) => (
              <TextRow
                key={k}
                label={k}
                mono
                wide
                value={form.paths[k]}
                placeholder={`/usr/bin/${k}`}
                onChange={(v) => edit((f) => ({ ...f, paths: { ...f.paths, [k]: v } }))}
                error={issueOf(`paths.${k}`)}
              />
            ))}
          </FormRows>
        </fieldset>
        <fieldset className="set-fieldset">
          <legend>{T.proxy}</legend>
          <p className="set-note">{T.proxyHint}</p>
          <FormRows>
            {PROXY_KEYS.map(([k, name]) => (
              <TextRow
                key={k}
                label={name}
                mono
                wide
                value={form.proxy[k]}
                placeholder="http://10.0.0.1:3128"
                onChange={(v) => edit((f) => ({ ...f, proxy: { ...f.proxy, [k]: v } }))}
                error={issueOf(`proxy.${k}`)}
              />
            ))}
            <TextRow label="NO_PROXY" mono wide value={form.proxy.noProxy} placeholder="localhost,.internal" onChange={(v) => edit((f) => ({ ...f, proxy: { ...f.proxy, noProxy: v } }))} error={issueOf("proxy.noProxy")} />
          </FormRows>
        </fieldset>
        <FormRows>
          <TextAreaRow
            label={T.inheritEnv}
            hint={T.inheritEnvHint}
            mono
            rows={3}
            value={form.inheritEnv}
            placeholder="OPENAI_API_KEY"
            onChange={(v) => edit((f) => ({ ...f, inheritEnv: v }))}
            error={issueOf("inheritEnv")}
          />
          <NumberRow
            label={T.maxHostAgents}
            hint={T.maxHostAgentsHint}
            value={form.maxConcurrentHostAgents}
            min={1}
            max={16}
            step={1}
            onChange={(v) => edit((f) => ({ ...f, maxConcurrentHostAgents: v }))}
            error={issueOf("maxConcurrentHostAgents")}
          />
        </FormRows>
      </Section>
      <SaveFooter
        dirty={changes > 0}
        changes={changes}
        pending={save.isPending}
        problems={issues.map((i) => i.message)}
        saved={saved !== null}
        error={save.error}
        onReset={() => setForm(settingsFormOf(m))}
      />
      {saved === T.appliesOnReconnect && <Note>{saved}</Note>}
    </form>
  );
}

// ---------- 本机的 ssh 程序（14.1，第 20 节第 15 题） ----------

/** 所有机器共用的 ssh 程序（settings.remote.sshProgram）：离开输入框或按回车时自己保存，下次连接生效。 */
export function SshProgramSection() {
  const settings = useSettings();
  const system = useSystem();
  const platform = system.data?.platform ?? null;
  const flash = useSavedFlash();
  const save = useCommand((sshProgram: string | null) => commands.settingsUpdate({ remote: { sshProgram } }), { invalidate: () => [qk.settings()] });
  if (!settings.data) return null;
  return (
    <Section title={T.sshProgramTitle} desc={T.sshProgramDesc}>
      <FormRows>
        <AutoTextRow
          label={T.sshProgram}
          hint={T.sshProgramHint(platform)}
          mono
          value={settings.data.remote.sshProgram ?? ""}
          placeholder={platform === "win32" ? "C:\\Program Files\\OpenSSH\\ssh.exe" : "/usr/bin/ssh"}
          validate={(text) => sshProgramProblem(text, platform)}
          saver={{ isPending: save.isPending, error: save.error, reset: save.reset, saved: flash.on }}
          onSave={(text) => save.mutate(text.trim() || null, { onSuccess: () => flash.flash() })}
        />
      </FormRows>
    </Section>
  );
}

// ---------- 选中的机器 ----------

interface Removed {
  name: string;
  cleanup: ReturnType<typeof remoteCleanup>;
}

function MachineActions({ m, onRemoved }: { m: MachineView; onRemoved: (r: Removed) => void }) {
  const [dialog, setDialog] = useState<"disconnect" | "sdk" | "remove" | null>(null);
  const close = () => setDialog(null);
  const open = (which: "disconnect" | "sdk" | "remove", reset: () => void) => {
    reset();
    setDialog(which);
  };
  const connect = useCommand(() => commands.machineConnect(m.id), { invalidate });
  const disconnect = useCommand(() => commands.machineDisconnect(m.id), { invalidate, onSuccess: close });
  const sdk = useCommand(() => commands.machineInstallClaudeSdk(m.id), { invalidate, onSuccess: close });
  const remove = useCommand(() => commands.machineDelete(m.id), {
    invalidate,
    onSuccess: (res) => {
      close();
      const instanceId = (res.result as { instanceId?: unknown } | null)?.instanceId;
      onRemoved({ name: m.name, cleanup: remoteCleanup(typeof instanceId === "string" ? instanceId : m.instanceId, m.facts?.home ?? null) });
      navigate(links.settings("machines"));
    },
  });
  const connectWhy = connectBlocker(m);
  const disconnectWhy = disconnectBlocker(m);
  const sdkWhy = installSdkBlocker(m);
  const removeWhy = deleteBlocker(m);
  const sdkLabel = m.activity.installSdk === "running" ? T.installSdkRunning : m.activity.installSdk === "pending" ? T.installSdkPending : T.installSdk;
  return (
    <>
      <div className="actions-row">
        <Button size="sm" variant="primary" disabled={!!connectWhy || connect.isPending} title={connectWhy ?? undefined} onClick={() => connect.mutate()}>
          {m.link.state === "connecting" ? T.connecting : T.connect}
        </Button>
        <Button size="sm" disabled={!!disconnectWhy} title={disconnectWhy ?? undefined} onClick={() => open("disconnect", disconnect.reset)}>
          {T.disconnect}
        </Button>
        <Button size="sm" disabled={!!sdkWhy} title={sdkWhy ?? undefined} onClick={() => open("sdk", sdk.reset)}>
          {sdkLabel}
        </Button>
        <Button size="sm" variant="danger" disabled={!!removeWhy} title={removeWhy ?? undefined} onClick={() => open("remove", remove.reset)}>
          {T.remove}
        </Button>
      </div>
      {removeWhy && <p className="muted small">{`${T.remove}：${removeWhy}`}</p>}
      <ErrorBox error={connect.error} />
      <ConfirmDialog
        open={dialog === "disconnect"}
        title={T.disconnectTitle(m.name)}
        confirmLabel={T.disconnect}
        pending={disconnect.isPending}
        error={disconnect.error}
        onCancel={close}
        onConfirm={() => disconnect.mutate()}
      >
        <p>{T.disconnectBody}</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={dialog === "sdk"}
        title={T.installSdkTitle}
        confirmLabel={T.installSdkConfirm}
        confirmVariant="primary"
        pending={sdk.isPending}
        error={sdk.error}
        onCancel={close}
        onConfirm={() => sdk.mutate()}
      >
        <p>{T.installSdkBody}</p>
        <p>
          <ExternalLink url={T.installSdkTermsUrl}>{T.installSdkTerms}</ExternalLink>
        </p>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === "remove"} title={T.removeTitle(m.name)} confirmLabel={T.remove} pending={remove.isPending} error={remove.error} onCancel={close} onConfirm={() => remove.mutate()}>
        <p>{T.removeBody}</p>
      </ConfirmDialog>
    </>
  );
}

function MachineDetail({ m, onRemoved }: { m: MachineView; onRemoved: (r: Removed) => void }) {
  const attention = attentionOf(m);
  return (
    <>
      <div className="set-item-head">
        <h2>{m.name}</h2>
        <GoalButton scope={{ kind: "host", machineId: m.id }} />
        <StatusDot kind={linkKind(m)} label={linkText(m)} />
        {m.facts?.isolation === "pgroup" && <Tag tone="warn">进程组</Tag>}
      </div>
      <p className="set-item-note mono">
        {m.sshAlias}
        {m.port !== null ? `:${m.port}` : ""}
        <span className="set-sep">·</span>
        {T.lastReady} {m.lastReadyAt ? <Time iso={m.lastReadyAt} /> : T.never}
      </p>
      <Section>
        <div className="set-stack">
          {attention && m.link.state !== "host_key_changed" && <Note danger>{attention}</Note>}
          <MachineActions m={m} onRemoved={onRemoved} />
        </div>
      </Section>
      <HostKeyCard m={m} />
      <IdentityCard m={m} />
      <UnconfirmedSection m={m} />
      <ChecksTable m={m} />
      {/* 连接状态变了不重置正在改的表单：只有这几样变了才换一份 */}
      <MachineSettingsEditor key={`${m.id}:${JSON.stringify([m.sshAlias, m.port, m.enabled, m.settings])}`} m={m} />
    </>
  );
}

function RemovedNotice({ removed, onClose }: { removed: Removed; onClose: () => void }) {
  return (
    <Section title={T.removedTitle(removed.name)}>
      <div className="set-stack">
        <p>{T.removedBody}</p>
        <p className="mono">{removed.cleanup.dir}</p>
        {removed.cleanup.command && <CopyCommand text={removed.cleanup.command} />}
        <p className="muted small">{T.removedAll(removed.cleanup.root)}</p>
        <div className="actions-row">
          <Button size="sm" viewOnly onClick={onClose}>
            {T.removedOk}
          </Button>
        </div>
      </div>
    </Section>
  );
}

export function MachinesSettings({ itemId }: { itemId: string | null }) {
  const machines = useMachines();
  const [removed, setRemoved] = useState<Removed | null>(null);
  const list = machines.data?.items ?? [];
  const selected = itemId === "new" ? null : (list.find((m) => m.id === itemId) ?? list[0] ?? null);
  const creating = itemId === "new" || (!list.length && !machines.isPending);
  return (
    <>
      <Section
        title={T.section}
        desc={T.sectionDesc}
        count={machines.isPending ? null : list.length}
        actions={
          !creating && (
            <ButtonLink size="sm" icon="plus" href={links.settings("machines", "new")}>
              {T.add}
            </ButtonLink>
          )
        }
      >
        <ErrorBox error={machines.error} />
        {list.length > 0 && (
          <FormRows>
            <Rows>
              {list.map((m) => {
                const badge = unconfirmedBadge(m);
                return (
                  <Row
                    key={m.id}
                    href={links.settings("machines", m.id)}
                    selected={selected?.id === m.id}
                    icon="monitor"
                    title={m.name}
                    sub={
                      <>
                        <span className="mono">{m.sshAlias}</span>
                        <span className="set-sep">·</span>
                        {T.lastReady} {m.lastReadyAt ? <Time iso={m.lastReadyAt} /> : T.never}
                      </>
                    }
                    titleAttr={m.sshAlias}
                    status={<StatusDot kind={linkKind(m)} label={linkText(m)} />}
                    trailing={badge ? <Tag tone="warn">{badge}</Tag> : undefined}
                    chevron
                  />
                );
              })}
            </Rows>
          </FormRows>
        )}
      </Section>
      {removed && <RemovedNotice removed={removed} onClose={() => setRemoved(null)} />}
      {machines.isPending ? (
        <Loading />
      ) : creating || !selected ? (
        <MachineAdd machines={list} />
      ) : (
        <MachineDetail key={selected.id} m={selected} onRemoved={setRemoved} />
      )}
      <SshProgramSection />
    </>
  );
}
