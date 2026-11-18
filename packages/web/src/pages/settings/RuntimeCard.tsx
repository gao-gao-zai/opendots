// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 外部智能体的一张卡片（m4-spec 11.2 第一条）：平时只露名字、种类、状态、版本提示、启用开关、默认模型；
// 档位和约束强度、各家的设置收在两个折叠里。要你做点什么的（没装、要登录、出错、关了代理）才多一行提醒。
// 改动一律马上提交（runtime.update、settings.update），只有"更多设置"里的几项一起点保存。
import { Fragment, useEffect, useId, useState } from "react";
import type { ReactNode } from "react";
import { PRESET_LABEL, isDeepseekHarness, runtimeKindLabel } from "@opendots/contracts";
import type { AgentRuntime, ClaudeAuth, RuntimeClaude, RuntimeModelApi, Settings, SystemInfo, SystemStatus, WindowsSandboxMode } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import type { InputOf } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { runtimeCommands, useRuntimeInstall } from "../../api/runtimes.ts";
import { Button } from "../../components/Button.tsx";
import { Segmented, Switch } from "../../components/Controls.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FieldRow, FormRows, SelectRow, SwitchRow, TextArea, TextAreaRow, TextField, TextRow } from "../../components/fields.tsx";
import { Menu } from "../../components/Menu.tsx";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { rtText, runtimeSourceLabel, t, windowsSandboxMode } from "../../i18n/zh.ts";
import {
  FILLABLE_LEVELS,
  INSTALLING_MESSAGE,
  attentionText,
  claudeConfigDir,
  claudeLoginCommand,
  envText,
  errorMessage,
  hasBlockingProblem,
  launchFormFrom,
  launchFormProblems,
  launchFromForm,
  levelRows,
  modelOptions,
  parseEnv,
  proxyOffLaunch,
  realKeyInEnv,
  runtimeStateView,
  secretEnvText,
  secretNameOk,
  showInstall,
  supportedLevelsText,
} from "./runtimeForm.ts";
import type { LaunchForm, LevelForm } from "./runtimeForm.ts";

type UpdateBody = Omit<InputOf<"runtime.update">, "runtimeId">;

/** 卡片要用到的页面级数据。 */
export interface RuntimeCardEnv {
  system: SystemInfo | undefined;
  settings: Settings | undefined;
  /** 密钥名候选的 <datalist> id（页面上放一份）。 */
  secretListId: string;
}

/** 请它检测后多久还没有结果就不再显示"检测中"（dsh 冷启动约 8 秒，Claude 要起独立进程）。 */
const PROBE_WAIT_MS = 120_000;

/**
 * "检测中"只有网页自己知道：条目上没有这个状态。点了重新检测、启用、改了启动命令或认证之后记下当时的检测结果，
 * 检测结果变了（事件流带来新的快照）或者等太久，就不算在检测了。
 */
function useProbeMark(rt: AgentRuntime) {
  const key = JSON.stringify(rt.status);
  const [mark, setMark] = useState<string | null>(null);
  useEffect(() => {
    if (mark !== null && mark !== key) setMark(null);
  }, [key, mark]);
  useEffect(() => {
    if (mark === null) return;
    const h = window.setTimeout(() => setMark(null), PROBE_WAIT_MS);
    return () => window.clearTimeout(h);
  }, [mark]);
  return { probing: mark !== null && mark === key, mark: () => setMark(key), clear: () => setMark(null) };
}

/** runtime.update：改了会触发检测的（启用、启动命令、认证、模型接口）先标上"检测中"，服务端说没排检测就去掉。 */
function useRuntimeUpdate(rt: AgentRuntime, probe: ReturnType<typeof useProbeMark>) {
  const cmd = useCommand((b: UpdateBody) => runtimeCommands.update(rt.id, b), {
    invalidate: () => [qk.runtimes(), qk.system()],
    onSuccess: (res) => {
      if ((res.result as { probing?: unknown } | null | undefined)?.probing !== true) probe.clear();
    },
  });
  const send = (b: UpdateBody, after?: () => void) => {
    const probes = b.enabled === true || b.launch !== undefined || b.modelApi !== undefined || b.claude !== undefined;
    if (probes) probe.mark();
    cmd.mutate(b, { onError: () => probe.clear(), onSuccess: () => after?.() });
  };
  return { ...cmd, send };
}

/** 一行里的一段提醒（琥珀点；danger 红点）。 */
function NoteRow({ children, danger }: { children: ReactNode; danger?: boolean }) {
  return (
    <div className="set-row set-row-note">
      <div className={`notice${danger ? " danger" : ""}`}>{children}</div>
    </div>
  );
}

function ErrorRow({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div className="set-row set-row-note">
      <div className="set-row-err">
        <ErrorBox error={error} />
      </div>
    </div>
  );
}

/** 折叠开关（样子和 Fold 的摘要一样），展开的内容是卡片里接下来的几行。 */
function Toggle({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button type="button" className="rt-toggle" aria-expanded={open} onClick={onToggle}>
      {children}
    </button>
  );
}

// ---------- 头一行：名字、种类、状态、操作 ----------

function StatusLine({ rt, probing, env }: { rt: AgentRuntime; probing: boolean; env: RuntimeCardEnv }) {
  const view = runtimeStateView(rt, probing);
  const parts: ReactNode[] = [<StatusDot key="st" kind={view.kind} label={view.label} />];
  if (rt.status.version) parts.push(<span key="v" className="mono">{rt.status.version}</span>);
  if (rt.kind === "codex" && rt.status.state === "ready" && env.system?.codex.loggedIn) parts.push(<span key="l">{rtText.loggedIn}</span>);
  if (rt.status.versionMessage) parts.push(<span key="vm">{rt.status.versionMessage}</span>);
  if (!rt.status.probedAt && !probing) parts.push(<span key="n">{rtText.never}</span>);
  return (
    <div className="rt-status">
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && <span className="set-sep">·</span>}
          {p}
        </Fragment>
      ))}
    </div>
  );
}

// ---------- 默认模型 ----------

function ModelRow({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ReturnType<typeof useProbeMark> }) {
  const update = useRuntimeUpdate(rt, probe);
  const settings = env.settings;
  // Codex 的默认模型在设置里（m4-spec 2.2），整段 codex 一起交（别的几项照服务端现在的值）。
  const codexSave = useCommand((m: string | null) => commands.settingsUpdate({ codex: { ...settings?.codex, defaultModel: m } }), {
    invalidate: () => [qk.settings()],
  });
  const isCodex = rt.kind === "codex";
  const current = isCodex ? (settings?.codex.defaultModel ?? null) : rt.defaultModel;
  const models = isCodex && rt.status.models.length === 0 ? (env.system?.codex.models ?? []) : rt.status.models;
  const error = isCodex ? codexSave.error : update.error;
  return (
    <SelectRow
      label={rtText.defaultModel}
      value={current ?? ""}
      options={modelOptions(models, current)}
      disabled={isCodex ? !settings || codexSave.isPending : update.isPending}
      error={error ? errorMessage(error) : undefined}
      onChange={(v) => {
        const m = v || null;
        if (isCodex) codexSave.mutate(m);
        else update.send({ defaultModel: m });
      }}
    />
  );
}

// ---------- 模型密钥、代理（m4-spec 9.2） ----------

/** 密钥名：输入框带候选（各处引用过的名字），改了才出现"保存"。 */
function SecretRow({ value, listId, pending, error, onSave }: { value: string | null; listId: string; pending: boolean; error: unknown; onSave: (name: string | null) => void }) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [value]);
  const text = draft ?? value ?? "";
  const name = text.trim();
  const changed = draft !== null && name !== (value ?? "");
  const bad = name !== "" && !secretNameOk(name);
  const save = () => {
    if (changed && !bad && !pending) onSave(name || null);
  };
  return (
    <FieldRow
      label={rtText.secret}
      hint={value ? undefined : rtText.secretHint}
      htmlFor={id}
      error={bad ? rtText.secretBad : error ? errorMessage(error) : undefined}
    >
      <span className="set-inline-ctl">
        <input
          id={id}
          className="input set-text mono"
          list={listId}
          value={text}
          placeholder={rtText.secretPlaceholder}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={bad || undefined}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            save();
          }}
        />
        {changed && (
          <Button size="sm" disabled={bad || pending} onClick={save}>
            {pending ? t.common.saving : rtText.save}
          </Button>
        )}
      </span>
    </FieldRow>
  );
}

/** dsh、其他 ACP 的模型接口：用哪个密钥、经不经本机代理；关了代理写明真密钥会被同一用户的 Agent 读到。 */
function ModelApiRows({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ReturnType<typeof useProbeMark> }) {
  const secret = useRuntimeUpdate(rt, probe);
  const proxy = useRuntimeUpdate(rt, probe);
  const [confirmOff, setConfirmOff] = useState(false);
  const api = rt.modelApi;
  const pairs = secretEnvText(rt.launch?.secretEnv ?? {});
  const warning = realKeyInEnv(rt) && (
    <NoteRow danger>
      {rtText.proxyOffWarning}
      {pairs && ` ${rtText.proxyOffSecrets(pairs)}`}
    </NoteRow>
  );
  if (!api) {
    return (
      <>
        <FieldRow label={rtText.secret}>
          <span className="muted">{rtText.noModelApi}</span>
        </FieldRow>
        {warning}
      </>
    );
  }
  const moving = proxyOffLaunch(rt);
  return (
    <>
      <SecretRow
        value={api.secretName}
        listId={env.secretListId}
        pending={secret.isPending}
        error={secret.error}
        onSave={(secretName) => secret.send({ modelApi: { ...api, secretName } })}
      />
      <FieldRow label={rtText.proxy} hint={api.useProxy ? rtText.proxyHint : undefined}>
        <Switch
          checked={api.useProxy}
          label={rtText.proxy}
          disabled={proxy.isPending}
          onChange={(on) => {
            proxy.reset();
            if (on) proxy.send({ modelApi: { ...api, useProxy: true } });
            else setConfirmOff(true);
          }}
        />
      </FieldRow>
      {warning}
      {!confirmOff && <ErrorRow error={proxy.error} />}
      <ConfirmDialog
        open={confirmOff}
        title={rtText.proxyOffTitle}
        confirmLabel={rtText.proxyOffConfirm}
        pending={proxy.isPending}
        error={proxy.error}
        onCancel={() => {
          proxy.reset();
          setConfirmOff(false);
        }}
        onConfirm={() => proxy.send({ modelApi: { ...api, useProxy: false }, ...(moving ? { launch: moving.launch } : {}) }, () => setConfirmOff(false))}
      >
        <p>{rtText.proxyOffWarning}</p>
        {moving && <p>{rtText.proxyOffMoves(moving.secret, moving.env)}</p>}
      </ConfirmDialog>
    </>
  );
}

// ---------- Claude 的认证（m4-spec 5.6） ----------

function ClaudeAuthRows({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ReturnType<typeof useProbeMark> }) {
  const auth = useRuntimeUpdate(rt, probe);
  const secret = useRuntimeUpdate(rt, probe);
  const claude: RuntimeClaude = rt.claude ?? { auth: "api_key", configDir: null, executable: null };
  const sys = env.system;
  const defaultDir = sys ? claudeConfigDir(sys.dataDir, sys.platform, rt.id) : null;
  const [noDir, setNoDir] = useState(false);
  const choose = (v: ClaudeAuth) => {
    if (v === claude.auth) return;
    setNoDir(false);
    if (v === "subscription") {
      const configDir = claude.configDir ?? defaultDir;
      if (!configDir) {
        setNoDir(true);
        return;
      }
      auth.send({ claude: { ...claude, auth: v, configDir } });
    } else {
      // 换回 API 密钥：服务端补上默认的 Anthropic 接口；配置目录按 Agent 分开，条目上不留
      auth.send({ claude: { ...claude, auth: v, configDir: null } });
    }
  };
  const dir = claude.configDir ?? defaultDir;
  return (
    <>
      <FieldRow label={rtText.auth} error={noDir ? rtText.noConfigDir : auth.error ? errorMessage(auth.error) : undefined}>
        <Segmented<ClaudeAuth>
          label={rtText.auth}
          value={claude.auth}
          onChange={choose}
          options={[
            { value: "api_key", label: rtText.authApiKey, disabled: auth.isPending },
            { value: "subscription", label: rtText.authSubscription, disabled: auth.isPending },
          ]}
        />
      </FieldRow>
      {claude.auth === "api_key" ? (
        <SecretRow
          value={rt.modelApi?.secretName ?? null}
          listId={env.secretListId}
          pending={secret.isPending}
          error={secret.error}
          onSave={(secretName) => secret.send({ modelApi: { ...(rt.modelApi ?? ANTHROPIC_API), secretName } })}
        />
      ) : (
        <>
          <FieldRow label={rtText.login} hint={rtText.loginHint} stacked>
            {dir && <div className="cmd">{claudeLoginCommand(dir, sys?.platform ?? "linux", claude.executable)}</div>}
            {!claude.configDir && dir && (
              <div>
                <Button size="sm" disabled={auth.isPending} onClick={() => auth.send({ claude: { ...claude, configDir: dir } })}>
                  {rtText.useDir}
                </Button>
              </div>
            )}
          </FieldRow>
          <NoteRow>{rtText.subscriptionRisk}</NoteRow>
        </>
      )}
    </>
  );
}

const ANTHROPIC_API: RuntimeModelApi = { upstreamUrl: "https://api.anthropic.com", secretName: null, useProxy: true };

// ---------- 档位和约束强度（m4-spec 3.2，按这个条目展开） ----------

function LevelsRow({ rt }: { rt: AgentRuntime }) {
  const generic = rt.kind === "acp" && !isDeepseekHarness(rt);
  return (
    <div className="set-row rt-levels">
      <dl className="rt-level-list">
        {levelRows(rt).map((r) => (
          <Fragment key={r.level}>
            <dt>{r.label}</dt>
            <dd className={r.supported ? undefined : "muted"}>
              {r.text}
              {r.approval && <span className="rt-approval">{rtText.levelApproval}</span>}
            </dd>
          </Fragment>
        ))}
      </dl>
      <div className="set-note">
        {rtText.levelsNote}
        {generic && rtText.levelsAcpNote}
      </div>
    </div>
  );
}

// ---------- 更多设置 ----------

/** 更多设置的最后一行：没保存的改动、保存出错、已保存。 */
function SaveRow({
  dirty,
  pending,
  saved,
  error,
  problem,
  onSave,
  onReset,
}: {
  dirty: boolean;
  pending: boolean;
  saved: boolean;
  error: unknown;
  problem: string | null;
  onSave: () => void;
  onReset: () => void;
}) {
  return (
    <div className="set-row rt-save">
      {!!error && (
        <div className="set-row-err">
          <ErrorBox error={error} />
        </div>
      )}
      <span className={`rt-save-msg${problem ? " set-err-text" : ""}`} role="status">
        {problem ?? (saved && !dirty ? rtText.saved : "")}
      </span>
      <Button size="sm" disabled={!dirty || pending} onClick={onReset}>
        {t.settings.revert}
      </Button>
      <Button size="sm" variant="primary" disabled={!dirty || pending || !!problem} onClick={onSave}>
        {pending ? t.common.saving : rtText.save}
      </Button>
    </div>
  );
}

/** 草稿：没动过时是 null，跟着服务端的值走；保存成功后清掉。 */
function useDraft<T>(fromServer: () => T) {
  const [draft, setDraft] = useState<T | null>(null);
  const [saved, setSaved] = useState(false);
  const server = fromServer();
  const value = draft ?? server;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(server);
  return {
    value,
    dirty,
    saved,
    set: (v: T) => {
      setSaved(false);
      setDraft(v);
    },
    reset: () => setDraft(null),
    done: () => {
      setDraft(null);
      setSaved(true);
    },
  };
}

const SANDBOX_OPTIONS = (Object.keys(windowsSandboxMode) as WindowsSandboxMode[]).map((v) => ({ value: v, label: windowsSandboxMode[v] }));

type SandboxState = NonNullable<SystemStatus["codex"]["windowsSandbox"]>;

function asSandbox(v: unknown): SandboxState | null {
  const s = v as Partial<SandboxState> | null;
  return s && typeof s === "object" && typeof s.mode === "string" ? (s as SandboxState) : null;
}

/** Windows 沙箱的状态和初始化入口（原来"系统和 Codex"里的那一块）；不是 Windows 的只写一句。 */
function SandboxRow({ system }: { system: SystemInfo | undefined }) {
  const setup = useCommand(() => commands.windowsSandboxSetup(), { invalidate: () => [qk.system()] });
  const sb = asSandbox(system?.codex.windowsSandbox);
  if (system?.platform !== "win32" && !sb) {
    return (
      <FieldRow label={rtText.sandboxState}>
        <span className="muted">{rtText.notWindows}</span>
      </FieldRow>
    );
  }
  return (
    <FieldRow label={rtText.sandboxState} hint={rtText.sandboxSetupHint}>
      <span className="set-inline-ctl">
        {sb && (
          <span className="set-inline">
            {label(sb.mode)}
            {sb.effective ? `（实际用 ${sb.effective}）` : ""}
            {sb.readiness && <span className="muted">{sb.readiness}</span>}
            {sb.probeOk !== null && (
              <StatusDot status={sb.probeOk ? "ready" : "failed"} label={sb.probeOk ? "自检通过" : "自检没通过"} title={sb.probeMessage ?? undefined} />
            )}
          </span>
        )}
        <Button size="sm" disabled={setup.isPending || !!sb?.setupInProgress} onClick={() => setup.mutate()}>
          {sb?.setupInProgress ? rtText.sandboxSetupRunning : rtText.sandboxSetup}
        </Button>
      </span>
      {!!setup.error && (
        <div className="set-row-err">
          <ErrorBox error={setup.error} />
        </div>
      )}
    </FieldRow>
  );
}

function label(mode: string | undefined): string {
  return mode && mode in windowsSandboxMode ? windowsSandboxMode[mode as WindowsSandboxMode] : (mode ?? "—");
}

/** Codex：程序、CODEX_HOME、Windows 沙箱（settings.codex，m4-spec 2.2）。 */
function CodexConfig({ env }: { env: RuntimeCardEnv }) {
  const cur = env.settings?.codex;
  const d = useDraft(() => ({ binary: cur?.binary ?? "", codexHome: cur?.codexHome ?? "", windowsSandbox: cur?.windowsSandbox ?? ("auto" as WindowsSandboxMode) }));
  const save = useCommand(
    (v: typeof d.value) =>
      commands.settingsUpdate({ codex: { ...cur, binary: v.binary.trim() || null, codexHome: v.codexHome.trim() || null, windowsSandbox: v.windowsSandbox } }),
    { invalidate: () => [qk.settings()], onSuccess: () => d.done() },
  );
  const v = d.value;
  return (
    <>
      <TextRow label={rtText.codexBinary} hint={rtText.codexBinaryHint} mono wide value={v.binary} onChange={(binary) => d.set({ ...v, binary })} />
      <TextRow label="CODEX_HOME" hint={rtText.codexHomeHint} mono wide value={v.codexHome} onChange={(codexHome) => d.set({ ...v, codexHome })} />
      <SelectRow
        label={rtText.windowsSandbox}
        hint={rtText.windowsSandboxHint}
        value={v.windowsSandbox}
        options={SANDBOX_OPTIONS}
        onChange={(windowsSandbox) => d.set({ ...v, windowsSandbox })}
      />
      <SandboxRow system={env.system} />
      <SaveRow
        dirty={d.dirty}
        pending={save.isPending}
        saved={d.saved}
        error={save.error}
        problem={null}
        onSave={() => save.mutate(v)}
        onReset={() => {
          save.reset();
          d.reset();
        }}
      />
    </>
  );
}

/** Claude：claude 程序；用 API 密钥的还有上游地址。 */
function ClaudeConfig({ rt, probe }: { rt: AgentRuntime; probe: ReturnType<typeof useProbeMark> }) {
  const update = useRuntimeUpdate(rt, probe);
  const claude: RuntimeClaude = rt.claude ?? { auth: "api_key", configDir: null, executable: null };
  const d = useDraft(() => ({ executable: claude.executable ?? "", upstreamUrl: rt.modelApi?.upstreamUrl ?? "" }));
  const v = d.value;
  const apiKey = claude.auth === "api_key";
  const problem = apiKey && !v.upstreamUrl.trim() ? rtText.needUpstream : null;
  return (
    <>
      <TextRow label={rtText.claudeExecutable} hint={rtText.claudeExecutableHint} mono wide value={v.executable} onChange={(executable) => d.set({ ...v, executable })} />
      {apiKey && <TextRow label={rtText.upstream} hint={rtText.upstreamHint} mono wide value={v.upstreamUrl} onChange={(upstreamUrl) => d.set({ ...v, upstreamUrl })} />}
      <SaveRow
        dirty={d.dirty}
        pending={update.isPending}
        saved={d.saved}
        error={update.error}
        problem={problem}
        onSave={() =>
          update.send(
            {
              claude: { ...claude, executable: v.executable.trim() || null },
              ...(apiKey && rt.modelApi ? { modelApi: { ...rt.modelApi, upstreamUrl: v.upstreamUrl.trim() } } : {}),
            },
            d.done,
          )
        }
        onReset={() => {
          update.reset();
          d.reset();
        }}
      />
    </>
  );
}

/** 放进环境变量的密钥：一行一个 环境变量名=密钥名。 */
function secretEnvProblem(text: string): string | null {
  const { env, bad } = parseEnv(text);
  if (bad.length) return rtText.envBad(bad[0]!);
  const wrong = Object.values(env).find((n) => !secretNameOk(n));
  return wrong !== undefined ? rtText.secretBad : null;
}

/** 内置的 dsh：启动命令、上游地址、关了代理时放进环境变量的密钥。档位由平台按 3.2 节生成，不在这里改。 */
function DshConfig({ rt, probe }: { rt: AgentRuntime; probe: ReturnType<typeof useProbeMark> }) {
  const update = useRuntimeUpdate(rt, probe);
  const d = useDraft(() => ({ command: rt.launch?.command ?? "", upstreamUrl: rt.modelApi?.upstreamUrl ?? "", secretEnv: envText(rt.launch?.secretEnv ?? {}) }));
  const v = d.value;
  const problem = !v.command.trim() ? rtText.needCommand : rt.modelApi && !v.upstreamUrl.trim() ? rtText.needUpstream : secretEnvProblem(v.secretEnv);
  return (
    <>
      <TextRow label={rtText.command} hint={rtText.dshCommandHint} mono wide value={v.command} onChange={(command) => d.set({ ...v, command })} />
      {rt.modelApi && <TextRow label={rtText.upstream} hint={rtText.upstreamHint} mono wide value={v.upstreamUrl} onChange={(upstreamUrl) => d.set({ ...v, upstreamUrl })} />}
      <TextAreaRow label={rtText.secretEnv} hint={rtText.secretEnvHint} mono rows={2} value={v.secretEnv} onChange={(secretEnv) => d.set({ ...v, secretEnv })} />
      <SaveRow
        dirty={d.dirty}
        pending={update.isPending}
        saved={d.saved}
        error={update.error}
        problem={problem}
        onSave={() => {
          if (!rt.launch) return;
          update.send(
            {
              launch: { ...rt.launch, command: v.command.trim(), secretEnv: parseEnv(v.secretEnv).env },
              ...(rt.modelApi ? { modelApi: { ...rt.modelApi, upstreamUrl: v.upstreamUrl.trim() } } : {}),
            },
            d.done,
          );
        }}
        onReset={() => {
          update.reset();
          d.reset();
        }}
      />
    </>
  );
}

/**
 * 按档位的设置（m4-spec 3.7）：只读、每步审批、工作区可写各一个勾，勾上的填模式编号、参数、环境变量。
 * 完全访问总是支持，不用填。填本地命令的表单和你加的条目的"更多设置"共用。
 */
export function LevelsEditor({ levels, onChange }: { levels: Record<string, LevelForm>; onChange: (next: Record<string, LevelForm>) => void }) {
  return (
    <div className="rt-level-edit">
      {FILLABLE_LEVELS.map((l) => {
        const v = levels[l] ?? { on: false, modeId: "", args: "", env: "" };
        const set = (patch: Partial<LevelForm>) => onChange({ ...levels, [l]: { ...v, ...patch } });
        return (
          <div key={l} className="rt-level-item">
            <label className="check">
              <input type="checkbox" checked={v.on} onChange={(e) => set({ on: e.target.checked })} />
              <span>{rtText.levelOn(PRESET_LABEL[l])}</span>
            </label>
            {v.on && (
              <div className="form-row rt-level-fields">
                <TextField label={rtText.modeId} placeholder={rtText.modeIdHint} value={v.modeId} onChange={(modeId) => set({ modeId })} />
                <TextArea label={`${rtText.args}（${rtText.argsHint}）`} rows={2} mono value={v.args} onChange={(args) => set({ args })} />
                <TextArea label={`${rtText.env}（名字=值）`} rows={2} mono value={v.env} onChange={(env) => set({ env })} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface AcpDraft {
  launch: LaunchForm;
  useApi: boolean;
  upstreamUrl: string;
  tokenEnv: string;
  baseUrlEnv: string;
  secretEnv: string;
}

/** 你加的 ACP 条目：名字、启动命令、按档位的设置、经不经 OpenDots 给模型密钥、放进环境变量的密钥。 */
function AcpConfig({ rt, probe }: { rt: AgentRuntime; probe: ReturnType<typeof useProbeMark> }) {
  const update = useRuntimeUpdate(rt, probe);
  const d = useDraft<AcpDraft>(() => ({
    launch: launchFormFrom(rt.name, rt.launch),
    useApi: !!rt.modelApi,
    upstreamUrl: rt.modelApi?.upstreamUrl ?? "",
    tokenEnv: rt.modelApi?.tokenEnv ?? "",
    baseUrlEnv: rt.modelApi?.baseUrlEnv ?? "",
    secretEnv: envText(rt.launch?.secretEnv ?? {}),
  }));
  const v = d.value;
  const f = v.launch;
  const setLaunch = (patch: Partial<LaunchForm>) => d.set({ ...v, launch: { ...f, ...patch } });
  const p = launchFormProblems(f);
  const apiProblem = v.useApi && !v.upstreamUrl.trim() ? rtText.needUpstream : null;
  const problem = p.name ?? p.command ?? p.env ?? apiProblem ?? secretEnvProblem(v.secretEnv);
  const save = () => {
    const launch = { ...launchFromForm(f, rt.launch), secretEnv: parseEnv(v.secretEnv).env };
    const modelApi: RuntimeModelApi | null = v.useApi
      ? {
          ...(rt.modelApi ?? { secretName: null, useProxy: true }),
          upstreamUrl: v.upstreamUrl.trim(),
          tokenEnv: v.tokenEnv.trim() || undefined,
          baseUrlEnv: v.baseUrlEnv.trim() || undefined,
        }
      : null;
    update.send({ ...(f.name.trim() !== rt.name ? { name: f.name.trim() } : {}), launch, modelApi }, d.done);
  };
  return (
    <>
      <TextRow label={rtText.name} hint={rtText.nameHint} maxLength={40} value={f.name} onChange={(name) => setLaunch({ name })} />
      <TextRow label={rtText.command} hint={rtText.commandHint} mono wide value={f.command} onChange={(command) => setLaunch({ command })} />
      <TextAreaRow label={rtText.args} hint={rtText.argsHint} mono rows={2} value={f.args} onChange={(args) => setLaunch({ args })} />
      <TextAreaRow label={rtText.env} hint={rtText.envHint} mono rows={2} value={f.env} onChange={(env) => setLaunch({ env })} />
      {p.secretLike && <NoteRow>{p.secretLike}</NoteRow>}
      <FieldRow label={rtText.levels} hint={rtText.levelsHint} stacked>
        <LevelsEditor levels={f.levels} onChange={(levels) => setLaunch({ levels })} />
      </FieldRow>
      <SwitchRow label={rtText.useModelApi} hint={rtText.useModelApiHint} checked={v.useApi} onChange={(useApi) => d.set({ ...v, useApi })} />
      {v.useApi && (
        <>
          <TextRow label={rtText.upstream} hint={rtText.upstreamHint} mono wide value={v.upstreamUrl} onChange={(upstreamUrl) => d.set({ ...v, upstreamUrl })} />
          <TextRow label={rtText.tokenEnv} mono value={v.tokenEnv} placeholder="ANTHROPIC_API_KEY" onChange={(tokenEnv) => d.set({ ...v, tokenEnv })} />
          <TextRow label={rtText.baseUrlEnv} mono value={v.baseUrlEnv} placeholder="ANTHROPIC_BASE_URL" onChange={(baseUrlEnv) => d.set({ ...v, baseUrlEnv })} />
        </>
      )}
      <TextAreaRow label={rtText.secretEnv} hint={rtText.secretEnvHint} mono rows={2} value={v.secretEnv} onChange={(secretEnv) => d.set({ ...v, secretEnv })} />
      <SaveRow
        dirty={d.dirty}
        pending={update.isPending}
        saved={d.saved}
        error={update.error}
        problem={hasBlockingProblem(p) || problem ? problem : null}
        onSave={save}
        onReset={() => {
          update.reset();
          d.reset();
        }}
      />
    </>
  );
}

function ConfigRows({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ReturnType<typeof useProbeMark> }) {
  if (rt.kind === "codex") return <CodexConfig env={env} />;
  if (rt.kind === "claude") return <ClaudeConfig rt={rt} probe={probe} />;
  if (isDeepseekHarness(rt)) return <DshConfig rt={rt} probe={probe} />;
  return <AcpConfig rt={rt} probe={probe} />;
}

// ---------- 卡片 ----------

export function RuntimeCard({ rt, env }: { rt: AgentRuntime; env: RuntimeCardEnv }) {
  const probe = useProbeMark(rt);
  const install = useRuntimeInstall(rt.id);
  const enable = useRuntimeUpdate(rt, probe);
  const probeCmd = useCommand(() => runtimeCommands.probe(rt.id), { invalidate: () => [qk.runtimes()] });
  const remove = useCommand(() => runtimeCommands.remove(rt.id), {
    invalidate: () => [qk.runtimes(), qk.system()],
    onSuccess: () => setRemoving(false),
  });
  const [removing, setRemoving] = useState(false);
  const [showLevels, setShowLevels] = useState(false);
  const [showConfig, setShowConfig] = useState(false);

  // 装好了服务端接着检测：标上"检测中"
  const phase = install.phase;
  useEffect(() => {
    if (phase.kind === "done") {
      probe.mark();
      install.dismiss();
    }
  }, [phase.kind]);

  const installing = phase.kind === "running" || rt.status.message === INSTALLING_MESSAGE;
  const failed = phase.kind === "failed" ? phase.message : null;
  const attention = failed ? null : attentionText(rt);
  const builtin = rt.source === "builtin";
  const headError = enable.error ?? probeCmd.error;

  return (
    <FormRows className="rt-card">
      <div className="set-row rt-head">
        <div className="lab">
          <div className="rt-title">
            <span className="set-card-title">{rt.name}</span>
            <Tag>{runtimeKindLabel(rt)}</Tag>
            {!builtin && <Tag>{runtimeSourceLabel[rt.source]}</Tag>}
          </div>
          <StatusLine rt={rt} probing={probe.probing} env={env} />
        </div>
        <div className="set-row-actions rt-actions">
          {(showInstall(rt) || installing) && (
            <Button size="sm" disabled={installing} onClick={() => void install.start(false)}>
              {installing ? rtText.installing : rtText.install}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={probe.probing || probeCmd.isPending || installing}
            onClick={() => {
              enable.reset();
              probe.mark();
              probeCmd.mutate(undefined, { onError: () => probe.clear() });
            }}
          >
            {rtText.probe}
          </Button>
          <Switch
            checked={rt.enabled}
            label={rtText.enabledLabel(rt.name)}
            disabled={enable.isPending}
            onChange={(enabled) => {
              probeCmd.reset();
              enable.send({ enabled });
            }}
          />
          {builtin ? (
            <span className="set-menu-slot" />
          ) : (
            <Menu
              size="sm"
              label={rtText.menu(rt.name)}
              items={[
                {
                  label: rtText.remove,
                  icon: "trash",
                  danger: true,
                  onSelect: () => {
                    remove.reset();
                    setRemoving(true);
                  },
                },
              ]}
            />
          )}
        </div>
      </div>
      <ErrorRow error={headError} />
      {failed && <NoteRow danger>{failed.startsWith(rtText.installFailed) ? failed : `${rtText.installFailed}：${failed}`}</NoteRow>}
      {attention && <NoteRow danger={rt.status.state === "error"}>{attention}</NoteRow>}
      <ModelRow rt={rt} env={env} probe={probe} />
      {rt.kind === "claude" && <ClaudeAuthRows rt={rt} env={env} probe={probe} />}
      {rt.kind === "acp" && <ModelApiRows rt={rt} env={env} probe={probe} />}
      <div className="set-row rt-toggles">
        <Toggle open={showLevels} onToggle={() => setShowLevels(!showLevels)}>
          {rtText.levelsSummary(supportedLevelsText(rt))}
        </Toggle>
        <Toggle open={showConfig} onToggle={() => setShowConfig(!showConfig)}>
          {rtText.more}
        </Toggle>
      </div>
      {showLevels && <LevelsRow rt={rt} />}
      {showConfig && <ConfigRows rt={rt} env={env} probe={probe} />}
      <ConfirmDialog
        open={phase.kind === "confirm"}
        title={rtText.checksumTitle}
        confirmLabel={rtText.checksumConfirm}
        confirmVariant="primary"
        onCancel={install.dismiss}
        onConfirm={() => void install.start(true)}
      >
        <p>{rtText.checksumBody}</p>
        {phase.kind === "confirm" && phase.message && <p className="muted small">{phase.message}</p>}
      </ConfirmDialog>
      <ConfirmDialog
        open={removing}
        title={rtText.removeTitle(rt.name)}
        confirmLabel={rtText.remove}
        pending={remove.isPending}
        error={remove.error}
        onCancel={() => setRemoving(false)}
        onConfirm={() => remove.mutate()}
      >
        <p>{rtText.removeBody}</p>
      </ConfirmDialog>
    </FormRows>
  );
}
