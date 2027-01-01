// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 外部智能体的一张卡片（m4-spec 11.2 第一条）。
// 平时只露头一行（名字、状态、启用开关、"…"）和默认模型；要你做点什么的（没装、要登录、出错、关了代理）多一行提醒，
// 头上才露出"安装"或"检测"。档位和约束强度、各家的设置（认证、密钥、代理、命令）收在最下面一行的两个折叠里。
// 停用的条目只剩头一行和折叠（还能先在"更多设置"里选好密钥再启用）。
// 里程碑 5（m5-spec 3.3）：启用着的 Codex 多一行"给 Dot 当大脑"：dotToolCheck 的结论和"重新核对"。
// 保存只有一条规矩：卡片里的改动都自己保存。选的、开关马上交；打字的离开输入框（或按回车）时交，
// 没填好的不交、在这一行下面说哪里不对；交上了名字旁边短暂写"已保存"。没有保存按钮。
import { useRoute } from "../../lib/router.ts";
import { BuiltinSuggestionDraft } from "./BuiltinSuggestionDraft.tsx";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { PRESET_LABEL, isDeepseekHarness } from "@opendots/contracts";
import type { AgentRuntime, AntigravityAuth, ClaudeAuth, RuntimeAntigravity, RuntimeClaude, RuntimeModelApi, Settings, SystemInfo, SystemStatus, WindowsSandboxMode } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import type { InputOf } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { runtimeCommands, useDotToolRecheck, useRuntimeInstall } from "../../api/runtimes.ts";
import { Button } from "../../components/Button.tsx";
import { Segmented, Switch } from "../../components/Controls.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FieldRow, FormRows, SelectRow, TextArea, TextField } from "../../components/fields.tsx";
import { Menu } from "../../components/Menu.tsx";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { rtText, windowsSandboxMode } from "../../i18n/zh.ts";
import {
  FILLABLE_LEVELS,
  INSTALLING_MESSAGE,
  attentionText,
  builtinConfigOf,
  builtinModelPatch,
  builtinPositiveIntProblem,
  builtinSandboxNotice,
  claudeConfigDir,
  claudeLoginCommand,
  envProblem,
  envText,
  errorMessage,
  headerAction,
  kindTag,
  launchFormFrom,
  levelView,
  levelsFromForm,
  levelsProblem,
  modelOptions,
  needsSecret,
  normalizeEnv,
  normalizeLines,
  parseEnv,
  parseLines,
  probeLabel,
  proxyOffLaunch,
  realKeyInEnv,
  runtimeNameProblem,
  runtimeStateView,
  secretEnvProblem,
  secretEnvText,
  secretLikeEnvNames,
  secretNameOk,
  showModelRow,
  sourceText,
  supportedLevelsText,
  RUNTIME_NAME_MAX,
} from "./runtimeForm.ts";
import type { LevelForm } from "./runtimeForm.ts";
import { canRecheckDotTools, dotToolCheckText, dotToolCheckView, showDotToolCheck } from "./dotToolCheck.ts";
import { isRemoteRuntime, remoteOf, remotePatch, remotePathProblem, remoteRtText } from "./remoteRuntime.ts";

type UpdateBody = Omit<InputOf<"runtime.update">, "runtimeId">;
type CodexSettings = Settings["codex"];

/** 卡片要用到的页面级数据。 */
export interface RuntimeCardEnv {
  system: SystemInfo | undefined;
  settings: Settings | undefined;
  /** 密钥名候选的 <datalist> id（页面上放一份）。 */
  secretListId: string;
}

/** 请它检测后多久还没有结果就不再显示"检测中"（dsh 冷启动约 8 秒，Claude 要起独立进程）。 */
const PROBE_WAIT_MS = 120_000;
/** "已保存"亮多久。 */
const SAVED_MS = 2_000;

/**
 * "检测中"只有网页自己知道：条目上没有这个状态。点了检测、启用、改了启动命令或认证之后记下当时的检测结果，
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

type ProbeMark = ReturnType<typeof useProbeMark>;

/** 交上了以后短暂亮一下"已保存"（连着交几次，从最后一次算）。 */
export function useSavedFlash() {
  const [n, setN] = useState(0);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (n === 0) return;
    setOn(true);
    const h = window.setTimeout(() => setOn(false), SAVED_MS);
    return () => window.clearTimeout(h);
  }, [n]);
  return { on, flash: () => setN((x) => x + 1) };
}

/** 一项设置的提交情况：正在交、出错、刚交上。 */
export interface Saver {
  isPending: boolean;
  error: unknown;
  saved: boolean;
  reset: () => void;
}

/**
 * runtime.update：改了会触发检测的（启用、启动命令、认证、模型接口）先标上"检测中"，服务端说没排检测就去掉。
 * 每一行用自己的一份，出错、"已保存"都只算这一行的。
 */
function useRuntimeUpdate(rt: AgentRuntime, probe: ProbeMark) {
  const flash = useSavedFlash();
  const cmd = useCommand((b: UpdateBody) => runtimeCommands.update(rt.id, b), {
    invalidate: () => [qk.runtimes(), qk.system()],
    onSuccess: (res) => {
      if ((res.result as { probing?: unknown } | null | undefined)?.probing !== true) probe.clear();
    },
  });
  const send = (b: UpdateBody, after?: () => void) => {
    const probes = b.enabled === true || b.launch !== undefined || b.modelApi !== undefined || b.claude !== undefined || b.builtin !== undefined;
    if (probes) probe.mark();
    cmd.mutate(b, {
      onError: () => probe.clear(),
      onSuccess: () => {
        flash.flash();
        after?.();
      },
    });
  };
  return { ...cmd, send, saved: flash.on };
}

/** Codex 的几项在设置里（settings.codex，m4-spec 2.2）：整段 codex 一起交，别的几项照服务端现在的值。 */
function useCodexSave(env: RuntimeCardEnv) {
  const flash = useSavedFlash();
  const cmd = useCommand((patch: Partial<CodexSettings>) => commands.settingsUpdate({ codex: { ...env.settings?.codex, ...patch } }), {
    invalidate: () => [qk.settings()],
  });
  const send = (patch: Partial<CodexSettings>) => cmd.mutate(patch, { onSuccess: () => flash.flash() });
  return { ...cmd, send, saved: flash.on };
}

/** 名字后面短暂的"已保存"。 */
function Saved({ on }: { on: boolean }) {
  return on ? (
    <span className="rt-saved" role="status">
      {rtText.saved}
    </span>
  ) : null;
}

function withSaved(label: string, on: boolean): ReactNode {
  return (
    <>
      {label}
      <Saved on={on} />
    </>
  );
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

// ---------- 自己保存的一行文字 ----------

interface AutoTextProps {
  label: string;
  hint?: ReactNode;
  /** 服务端现在的值。 */
  value: string;
  saver: Saver;
  onSave: (text: string) => void;
  /** 交之前查一遍；返回一句话就不交，写在这一行下面。 */
  validate?: (text: string) => string | null;
  /** 比较改没改之前怎么规整（默认去掉首尾空白）。 */
  normalize?: (text: string) => string;
  mono?: boolean;
  placeholder?: string;
  maxLength?: number;
  /** 候选（<datalist> 的 id）。 */
  list?: string;
  /** 给了就是多行框（名字在上，框占满一行）。 */
  rows?: number;
}

const trimText = (s: string) => s.trim();

/** 一行文字：离开输入框或按回车（多行框只看离开）时自己保存；没改的、没填好的不交。 */
export function AutoTextRow({ label, hint, value, saver, onSave, validate, normalize = trimText, mono, placeholder, maxLength, list, rows }: AutoTextProps) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const sent = useRef<string | null>(null);
  // 服务端的值变了（交上了，或者别处改了）：草稿作废
  useEffect(() => {
    setDraft(null);
    setProblem(null);
    sent.current = null;
  }, [value]);
  const multiline = rows !== undefined;
  const text = draft ?? value;
  const commit = () => {
    if (draft === null || saver.isPending) return;
    const next = multiline ? draft : draft.trim();
    const p = validate?.(next) ?? null;
    setProblem(p);
    if (p) return;
    const norm = normalize(next);
    if (norm === normalize(value)) {
      setDraft(null);
      return;
    }
    if (sent.current === norm) return;
    sent.current = norm;
    onSave(next);
  };
  const edit = (v: string) => {
    setDraft(v);
    setProblem(null);
    sent.current = null;
    if (saver.error) saver.reset();
  };
  const error = problem ?? (saver.error ? errorMessage(saver.error) : undefined);
  const hintId = hint ? `${id}-d` : undefined;
  const errorId = error ? `${id}-e` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  return (
    <FieldRow label={withSaved(label, saver.saved)} hint={hint} htmlFor={id} hintId={hintId} error={error} errorId={errorId} stacked={multiline}>
      {multiline ? (
        <textarea
          id={id}
          className={mono ? "mono" : undefined}
          rows={rows}
          value={text}
          placeholder={placeholder}
          spellCheck={false}
          aria-describedby={describedBy}
          aria-invalid={error ? true : undefined}
          onChange={(e) => edit(e.target.value)}
          onBlur={commit}
        />
      ) : (
        <input
          id={id}
          className={`input set-text${mono ? " mono" : ""}`}
          value={text}
          placeholder={placeholder}
          maxLength={maxLength}
          list={list}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={describedBy}
          aria-invalid={error ? true : undefined}
          onChange={(e) => edit(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            commit();
          }}
        />
      )}
    </FieldRow>
  );
}

/** 改条目的一行文字（自己一份 runtime.update）。 */
function RtTextRow({ rt, probe, toBody, ...rest }: Omit<AutoTextProps, "saver" | "onSave"> & { rt: AgentRuntime; probe: ProbeMark; toBody: (text: string) => UpdateBody }) {
  const update = useRuntimeUpdate(rt, probe);
  return <AutoTextRow {...rest} saver={update} onSave={(text) => update.send(toBody(text))} />;
}

/** 改 settings.codex 的一行文字。 */
function CodexTextRow({ env, toPatch, ...rest }: Omit<AutoTextProps, "saver" | "onSave"> & { env: RuntimeCardEnv; toPatch: (text: string) => Partial<CodexSettings> }) {
  const save = useCodexSave(env);
  return <AutoTextRow {...rest} saver={save} onSave={(text) => save.send(toPatch(text))} />;
}

// ---------- 头一行：名字、状态、操作 ----------

function StatusLine({ rt, probing, env }: { rt: AgentRuntime; probing: boolean; env: RuntimeCardEnv }) {
  const view = runtimeStateView(rt, probing);
  const parts: ReactNode[] = [<StatusDot key="st" kind={view.kind} label={view.label} />];
  // 停用的只写"已停用"：版本、版本提示、已登录这些是给能用的看的
  if (rt.enabled) {
    if (rt.status.version) parts.push(<span key="v">{rt.status.version}</span>);
    if (rt.kind === "codex" && rt.status.state === "ready" && env.system?.codex.loggedIn) parts.push(<span key="l">{rtText.loggedIn}</span>);
    if (rt.kind === "builtin" && rt.status.sandbox) {
      parts.push(
        <span key="sb">
          {rt.status.sandbox.available ? rtText.builtinSandboxShortReady(rt.status.sandbox.mode) : rtText.builtinSandboxShortNone}
        </span>,
      );
    }
    if (rt.status.versionMessage) parts.push(<span key="vm">{rt.status.versionMessage}</span>);
    if (!rt.status.probedAt && !probing) parts.push(<span key="n">{rtText.never}</span>);
  }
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

// ---------- Codex 给 Dot 当大脑的工具核对（m5-spec 3.3） ----------

/** dotToolCheck 的结论和"重新核对"（POST /runtimes/:id/dot-tool-check，等核对完才回；dotToolCheck.ts）。 */
function DotToolCheckRow({ rt, probing, busy }: { rt: AgentRuntime; probing: boolean; busy: boolean }) {
  const recheck = useDotToolRecheck(rt.id);
  const view = dotToolCheckView(rt, probing, recheck.isPending);
  const ready = canRecheckDotTools(rt);
  return (
    <FieldRow
      label={dotToolCheckText.label}
      hint={
        <>
          <span className="rt-toolcheck" role="status">
            <i className={`st st-${view.kind}`} aria-hidden="true" />
            <span>{view.text}</span>
          </span>
          <span className="rt-toolcheck-why">{dotToolCheckText.hint}</span>
          {recheck.error && <ErrorBox error={recheck.error} />}
        </>
      }
    >
      <div className="set-row-actions">
        <Button
          size="sm"
          disabled={busy || recheck.isPending || !ready}
          title={ready ? dotToolCheckText.recheckNote : dotToolCheckText.recheckBlocked}
          onClick={() => recheck.mutate()}
        >
          {dotToolCheckText.recheck}
        </Button>
      </div>
    </FieldRow>
  );
}

// ---------- 默认模型 ----------

function ModelRow({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  const update = useRuntimeUpdate(rt, probe);
  const codexSave = useCodexSave(env);
  const isCodex = rt.kind === "codex";
  // Codex 的默认模型在设置里（m4-spec 2.2）
  const current = isCodex ? (env.settings?.codex.defaultModel ?? null) : rt.defaultModel;
  const models = isCodex && rt.status.models.length === 0 ? (env.system?.codex.models ?? []) : rt.status.models;
  const saver = isCodex ? codexSave : update;
  return (
    <SelectRow
      label={withSaved(rtText.defaultModel, saver.saved)}
      ariaLabel={rtText.defaultModel}
      value={current ?? ""}
      options={modelOptions(models, current)}
      disabled={isCodex ? !env.settings || codexSave.isPending : update.isPending}
      error={saver.error ? errorMessage(saver.error) : undefined}
      onChange={(v) => {
        const m = v || null;
        if (isCodex) codexSave.send({ defaultModel: m });
        else update.send({ defaultModel: m });
      }}
    />
  );
}

// ---------- 模型密钥、代理（m4-spec 9.2） ----------

/** 密钥名：输入框带候选（各处引用过的名字）。 */
function SecretRow({ rt, probe, env, value, toBody }: { rt: AgentRuntime; probe: ProbeMark; env: RuntimeCardEnv; value: string | null; toBody: (name: string | null) => UpdateBody }) {
  return (
    <RtTextRow
      rt={rt}
      probe={probe}
      label={rtText.secret}
      hint={value ? undefined : rtText.secretHint}
      value={value ?? ""}
      mono
      list={env.secretListId}
      placeholder={rtText.secretPlaceholder}
      validate={(name) => (name !== "" && !secretNameOk(name) ? rtText.secretBad : null)}
      toBody={(name) => toBody(name || null)}
    />
  );
}

/** 真密钥进了环境变量的提醒（m4-spec 9.2 末段）。 */
function ProxyOffNote({ rt }: { rt: AgentRuntime }) {
  const pairs = secretEnvText(rt.launch?.secretEnv ?? {});
  return (
    <NoteRow danger>
      {rtText.proxyOffWarning}
      {pairs && ` ${rtText.proxyOffSecrets(pairs)}`}
    </NoteRow>
  );
}

/** 经不经本机代理：关掉要确认，顺手把密钥放进它认的环境变量。 */
function ProxyRow({ rt, api, probe }: { rt: AgentRuntime; api: RuntimeModelApi; probe: ProbeMark }) {
  const proxy = useRuntimeUpdate(rt, probe);
  const [confirmOff, setConfirmOff] = useState(false);
  const moving = proxyOffLaunch(rt);
  return (
    <>
      <FieldRow label={withSaved(rtText.proxy, proxy.saved)} hint={api.useProxy ? rtText.proxyHint : undefined} error={!confirmOff && proxy.error ? errorMessage(proxy.error) : undefined}>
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

/** dsh、经 OpenDots 给密钥的 ACP：用哪个密钥、经不经本机代理。停用着关了代理的，提醒写在这里（启用着的写在卡片上）。 */
function ModelApiRows({ rt, api, env, probe }: { rt: AgentRuntime; api: RuntimeModelApi; env: RuntimeCardEnv; probe: ProbeMark }) {
  return (
    <>
      <SecretRow rt={rt} probe={probe} env={env} value={api.secretName} toBody={(secretName) => ({ modelApi: { ...api, secretName } })} />
      <ProxyRow rt={rt} api={api} probe={probe} />
      {!rt.enabled && realKeyInEnv(rt) && <ProxyOffNote rt={rt} />}
    </>
  );
}

// ---------- Claude 的认证（m4-spec 5.6） ----------

const NO_CLAUDE: RuntimeClaude = { auth: "api_key", configDir: null, executable: null };
const ANTHROPIC_API: RuntimeModelApi = { upstreamUrl: "https://api.anthropic.com", secretName: null, useProxy: true };
const NO_ANTIGRAVITY: RuntimeAntigravity = { auth: "oauth", executable: null, configDir: null, sandbox: true };
const GEMINI_API: RuntimeModelApi = { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: null, useProxy: true };

/** 订阅登录：在你自己的终端里跑的命令；条目上还没记配置目录的，给一个"用这个配置目录"。 */
function LoginRow({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  const update = useRuntimeUpdate(rt, probe);
  const claude = rt.claude ?? NO_CLAUDE;
  const sys = env.system;
  const dir = claude.configDir ?? (sys ? claudeConfigDir(sys.dataDir, sys.platform, rt.id) : null);
  return (
    <FieldRow label={rtText.login} hint={rtText.loginHint} stacked error={update.error ? errorMessage(update.error) : undefined}>
      {dir && <div className="cmd">{claudeLoginCommand(dir, sys?.platform ?? "linux", claude.executable)}</div>}
      {!claude.configDir && dir && (
        <div>
          <Button size="sm" disabled={update.isPending} onClick={() => update.send({ claude: { ...claude, configDir: dir } })}>
            {rtText.useDir}
          </Button>
        </div>
      )}
    </FieldRow>
  );
}

/** 卡片上露不露登录命令：启用着、订阅登录、检测说要登录。 */
function loginOnFace(rt: AgentRuntime): boolean {
  return rt.enabled && rt.kind === "claude" && rt.claude?.auth === "subscription" && rt.status.state === "needs_auth";
}

function ClaudeConfig({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  const auth = useRuntimeUpdate(rt, probe);
  const claude = rt.claude ?? NO_CLAUDE;
  const sys = env.system;
  const [noDir, setNoDir] = useState(false);
  const choose = (v: ClaudeAuth) => {
    if (v === claude.auth) return;
    setNoDir(false);
    auth.reset();
    if (v === "subscription") {
      const configDir = claude.configDir ?? (sys ? claudeConfigDir(sys.dataDir, sys.platform, rt.id) : null);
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
  const api = rt.modelApi;
  return (
    <>
      <FieldRow label={withSaved(rtText.auth, auth.saved)} error={noDir ? rtText.noConfigDir : auth.error ? errorMessage(auth.error) : undefined}>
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
        <>
          <SecretRow rt={rt} probe={probe} env={env} value={api?.secretName ?? null} toBody={(secretName) => ({ modelApi: { ...(api ?? ANTHROPIC_API), secretName } })} />
          {api && (
            <RtTextRow
              rt={rt}
              probe={probe}
              label={rtText.upstream}
              hint={rtText.upstreamHint}
              value={api.upstreamUrl}
              mono
              validate={(v) => (v ? null : rtText.needUpstream)}
              toBody={(upstreamUrl) => ({ modelApi: { ...api, upstreamUrl } })}
            />
          )}
        </>
      ) : (
        <>
          {!loginOnFace(rt) && <LoginRow rt={rt} env={env} probe={probe} />}
          <NoteRow>{rtText.subscriptionRisk}</NoteRow>
        </>
      )}
      <RtTextRow
        rt={rt}
        probe={probe}
        label={rtText.claudeExecutable}
        hint={rtText.claudeExecutableHint}
        value={claude.executable ?? ""}
        mono
        toBody={(v) => ({ claude: { ...claude, executable: v || null } })}
      />
    </>
  );
}

function AntigravityConfig({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  const auth = useRuntimeUpdate(rt, probe);
  const ag = rt.antigravity ?? NO_ANTIGRAVITY;
  const api = rt.modelApi;
  const sb = rt.status.antigravitySandbox;
  return (
    <>
      <FieldRow label={withSaved(rtText.auth, auth.saved)} error={auth.error ? errorMessage(auth.error) : undefined}>
        <Segmented<AntigravityAuth>
          label={rtText.auth}
          value={ag.auth}
          onChange={(v) => {
            if (v === ag.auth) return;
            auth.reset();
            auth.send({ antigravity: { ...ag, auth: v } });
          }}
          options={[
            { value: "oauth", label: "本机 OAuth / Keyring", disabled: auth.isPending },
            { value: "api_key", label: rtText.authApiKey, disabled: auth.isPending },
          ]}
        />
      </FieldRow>
      {ag.auth === "api_key" ? (
        <>
          <SecretRow rt={rt} probe={probe} env={env} value={api?.secretName ?? null} toBody={(secretName) => ({ modelApi: { ...(api ?? GEMINI_API), secretName } })} />
          <NoteRow>API 密钥由 OpenDots 代理保管。费用按用量和模型单价估算。</NoteRow>
          {api && (
            <RtTextRow
              rt={rt}
              probe={probe}
              label={rtText.upstream}
              hint={rtText.upstreamHint}
              value={api.upstreamUrl}
              mono
              validate={(v) => (v ? null : rtText.needUpstream)}
              toBody={(upstreamUrl) => ({ modelApi: { ...api, upstreamUrl } })}
            />
          )}
        </>
      ) : (
        <NoteRow>使用本机 Google 登录状态。不同的 Agent 可能共用同一个系统账户的凭据。</NoteRow>
      )}
      <RtTextRow
        rt={rt}
        probe={probe}
        label="CLI 路径（agy）"
        hint="留空时自动在默认安装目录与 PATH 中查找"
        value={ag.executable ?? ""}
        mono
        toBody={(v) => ({ antigravity: { ...ag, executable: v.trim() || null } })}
      />
      <RtTextRow
        rt={rt}
        probe={probe}
        label="Agent 配置父目录"
        hint="各 Agent 使用独立子目录。留空时由 OpenDots 管理。"
        value={ag.configDir ?? ""}
        mono
        toBody={(v) => ({ antigravity: { ...ag, configDir: v.trim() || null } })}
      />
      <FieldRow label="系统沙箱（--sandbox）" hint="仅检测终端隔离能力。受限档禁用任意命令，文件操作按权限规则处理。">
        <Switch
          checked={ag.sandbox}
          label="启用 Antigravity --sandbox"
          disabled={auth.isPending}
          onChange={(on) => {
            auth.reset();
            auth.send({ antigravity: { ...ag, sandbox: on } });
          }}
        />
      </FieldRow>
      {sb && <NoteRow>{sb.available ? "终端自检通过" : sb.message ?? "终端沙箱不可用"}</NoteRow>}
    </>
  );
}

// ---------- 档位和约束强度（m4-spec 3.2，按这个条目展开） ----------

function LevelsRow({ rt }: { rt: AgentRuntime }) {
  const generic = rt.kind === "acp" && !isDeepseekHarness(rt);
  const view = levelView(rt);
  return (
    <div className="set-row rt-levels">
      <dl className="rt-level-list">
        {view.rows.map((r) => (
          <Fragment key={r.level}>
            <dt>{r.label}</dt>
            <dd className={r.supported ? undefined : "muted"}>
              {r.text}
              {r.approval && <span className="rt-approval">{rtText.levelApproval}</span>}
            </dd>
          </Fragment>
        ))}
      </dl>
      {view.shared.map((s) => (
        <div key={s.text} className="rt-level-shared">
          {rtText.levelsShared(s.labels, s.text)}
        </div>
      ))}
      <div className="set-note">
        {rtText.levelsNote}
        {generic && rtText.levelsAcpNote}
      </div>
    </div>
  );
}

// ---------- 更多设置 ----------

const SANDBOX_OPTIONS = (Object.keys(windowsSandboxMode) as WindowsSandboxMode[]).map((v) => ({ value: v, label: windowsSandboxMode[v] }));

type SandboxState = NonNullable<SystemStatus["codex"]["windowsSandbox"]>;

function asSandbox(v: unknown): SandboxState | null {
  const s = v as Partial<SandboxState> | null;
  return s && typeof s === "object" && typeof s.mode === "string" ? (s as SandboxState) : null;
}

function sandboxLabel(mode: string | undefined): string {
  return mode && mode in windowsSandboxMode ? windowsSandboxMode[mode as WindowsSandboxMode] : (mode ?? "—");
}

/** Windows 沙箱的状态和初始化入口（原来"系统和 Codex"里的那一块）。只在 Windows 上露。 */
function SandboxRow({ sb }: { sb: SandboxState | null }) {
  const setup = useCommand(() => commands.windowsSandboxSetup(), { invalidate: () => [qk.system()] });
  return (
    <FieldRow label={rtText.sandboxState} hint={rtText.sandboxSetupHint}>
      <span className="set-inline-ctl">
        {sb && (
          <span className="set-inline">
            {sandboxLabel(sb.mode)}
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

/** Codex：程序、CODEX_HOME；在 Windows 上（或者后台报了沙箱状态）还有 Windows 沙箱两行（settings.codex，m4-spec 2.2）。 */
function CodexConfig({ env }: { env: RuntimeCardEnv }) {
  const cur = env.settings?.codex;
  const sandbox = useCodexSave(env);
  const sb = asSandbox(env.system?.codex.windowsSandbox);
  const windows = env.system?.platform === "win32" || !!sb;
  return (
    <>
      <CodexTextRow env={env} label={rtText.codexBinary} hint={windows ? rtText.codexBinaryWindowsHint : rtText.codexBinaryHint} mono value={cur?.binary ?? ""} toPatch={(v) => ({ binary: v || null })} />
      <CodexTextRow env={env} label="CODEX_HOME" hint={rtText.codexHomeHint} mono value={cur?.codexHome ?? ""} toPatch={(v) => ({ codexHome: v || null })} />
      {windows && (
        <>
          <SelectRow
            label={withSaved(rtText.windowsSandbox, sandbox.saved)}
            ariaLabel={rtText.windowsSandbox}
            value={cur?.windowsSandbox ?? "auto"}
            options={SANDBOX_OPTIONS}
            disabled={!cur || sandbox.isPending}
            error={sandbox.error ? errorMessage(sandbox.error) : undefined}
            onChange={(windowsSandbox) => sandbox.send({ windowsSandbox })}
          />
          <SandboxRow sb={sb} />
        </>
      )}
    </>
  );
}

/** 放进环境变量的密钥（没经代理时用）。 */
function SecretEnvRow({ rt, probe }: { rt: AgentRuntime; probe: ProbeMark }) {
  const launch = rt.launch;
  if (!launch) return null;
  return (
    <RtTextRow
      rt={rt}
      probe={probe}
      label={rtText.secretEnv}
      hint={rtText.secretEnvHint}
      value={envText(launch.secretEnv)}
      mono
      rows={2}
      validate={secretEnvProblem}
      normalize={normalizeEnv}
      toBody={(v) => ({ launch: { ...launch, secretEnv: parseEnv(v).env } })}
    />
  );
}

/** 内置的 dsh：密钥、代理、启动命令、上游地址、放进环境变量的密钥。档位由平台按 3.2 节生成，不在这里改。 */
function DshConfig({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  const launch = rt.launch;
  const api = rt.modelApi;
  return (
    <>
      {api && <ModelApiRows rt={rt} api={api} env={env} probe={probe} />}
      {launch && (
        <RtTextRow
          rt={rt}
          probe={probe}
          label={rtText.command}
          hint={rtText.dshCommandHint}
          value={launch.command}
          mono
          validate={(v) => (v ? null : rtText.needCommand)}
          toBody={(command) => ({ launch: { ...launch, command } })}
        />
      )}
      {api && (
        <RtTextRow
          rt={rt}
          probe={probe}
          label={rtText.upstream}
          hint={rtText.upstreamHint}
          value={api.upstreamUrl}
          mono
          validate={(v) => (v ? null : rtText.needUpstream)}
          toBody={(upstreamUrl) => ({ modelApi: { ...api, upstreamUrl } })}
        />
      )}
      <SecretEnvRow rt={rt} probe={probe} />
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

/** 卡片里的按档位设置：勾选马上交；框里打的字在焦点离开这一块时交。 */
function LevelsEditRow({ rt, probe }: { rt: AgentRuntime; probe: ProbeMark }) {
  const update = useRuntimeUpdate(rt, probe);
  const launch = rt.launch;
  const serverKey = JSON.stringify(launch?.levels ?? {});
  const [draft, setDraft] = useState<Record<string, LevelForm> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const sent = useRef<string | null>(null);
  useEffect(() => {
    setDraft(null);
    setProblem(null);
    sent.current = null;
  }, [serverKey]);
  const server = launchFormFrom(rt.name, launch).levels;
  const levels = draft ?? server;
  const commit = (next: Record<string, LevelForm>) => {
    if (!launch || update.isPending) return;
    const p = levelsProblem(next);
    setProblem(p);
    if (p) return;
    const out = levelsFromForm(next);
    const key = JSON.stringify(out);
    if (key === JSON.stringify(levelsFromForm(server)) || key === sent.current) return;
    sent.current = key;
    update.send({ launch: { ...launch, levels: out } });
  };
  const error = problem ?? (update.error ? errorMessage(update.error) : undefined);
  return (
    <FieldRow label={withSaved(rtText.levels, update.saved)} hint={rtText.levelsHint} stacked error={error}>
      <div
        onBlur={(e) => {
          if (draft && !e.currentTarget.contains(e.relatedTarget as Node | null)) commit(draft);
        }}
      >
        <LevelsEditor
          levels={levels}
          onChange={(next) => {
            setDraft(next);
            setProblem(null);
            if (update.error) update.reset();
            if (FILLABLE_LEVELS.some((l) => next[l]?.on !== levels[l]?.on)) commit(next);
          }}
        />
      </div>
    </FieldRow>
  );
}

/** 经 OpenDots 给模型密钥（你加的 ACP 条目）：关掉马上交；打开后填好上游地址才交。 */
function AcpModelApiRows({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  const toggle = useRuntimeUpdate(rt, probe);
  const [wantOn, setWantOn] = useState(false);
  const api = rt.modelApi;
  const on = !!api || wantOn;
  useEffect(() => {
    if (api) setWantOn(false);
  }, [api]);
  return (
    <>
      <FieldRow
        label={withSaved(rtText.useModelApi, toggle.saved)}
        hint={rtText.useModelApiHint}
        error={toggle.error ? errorMessage(toggle.error) : undefined}
      >
        <Switch
          checked={on}
          label={rtText.useModelApi}
          disabled={toggle.isPending}
          onChange={(next) => {
            toggle.reset();
            if (next) setWantOn(true);
            else if (api) toggle.send({ modelApi: null });
            else setWantOn(false);
          }}
        />
      </FieldRow>
      {on && (
        <RtTextRow
          rt={rt}
          probe={probe}
          label={rtText.upstream}
          hint={rtText.upstreamHint}
          value={api?.upstreamUrl ?? ""}
          mono
          placeholder="https://"
          validate={(v) => (v ? null : rtText.needUpstream)}
          toBody={(upstreamUrl) => ({ modelApi: { ...(api ?? { secretName: null, useProxy: true }), upstreamUrl } })}
        />
      )}
      {api && (
        <>
          <RtTextRow
            rt={rt}
            probe={probe}
            label={rtText.tokenEnv}
            value={api.tokenEnv ?? ""}
            mono
            placeholder="ANTHROPIC_API_KEY"
            toBody={(v) => ({ modelApi: { ...api, tokenEnv: v || undefined } })}
          />
          <RtTextRow
            rt={rt}
            probe={probe}
            label={rtText.baseUrlEnv}
            value={api.baseUrlEnv ?? ""}
            mono
            placeholder="ANTHROPIC_BASE_URL"
            toBody={(v) => ({ modelApi: { ...api, baseUrlEnv: v || undefined } })}
          />
          <ModelApiRows rt={rt} api={api} env={env} probe={probe} />
        </>
      )}
    </>
  );
}

/** 你加的 ACP 条目：来源、名字、启动命令、按档位的设置、经不经 OpenDots 给模型密钥、放进环境变量的密钥。 */
function AcpConfig({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  const launch = rt.launch;
  const secretLike = secretLikeEnvNames(launch?.env ?? {});
  return (
    <>
      <FieldRow label={rtText.source}>
        <span className="rt-plain">{sourceText(rt)}</span>
      </FieldRow>
      <RtTextRow
        rt={rt}
        probe={probe}
        label={rtText.name}
        hint={rtText.nameHint}
        value={rt.name}
        maxLength={RUNTIME_NAME_MAX}
        validate={runtimeNameProblem}
        toBody={(name) => ({ name })}
      />
      {launch && (
        <>
          <RtTextRow
            rt={rt}
            probe={probe}
            label={rtText.command}
            hint={rtText.commandHint}
            value={launch.command}
            mono
            validate={(v) => (v ? null : rtText.needCommand)}
            toBody={(command) => ({ launch: { ...launch, command } })}
          />
          <RtTextRow
            rt={rt}
            probe={probe}
            label={rtText.args}
            hint={rtText.argsHint}
            value={launch.args.join("\n")}
            mono
            rows={2}
            normalize={normalizeLines}
            toBody={(v) => ({ launch: { ...launch, args: parseLines(v) } })}
          />
          <RtTextRow
            rt={rt}
            probe={probe}
            label={rtText.env}
            hint={rtText.envHint}
            value={envText(launch.env)}
            mono
            rows={2}
            validate={envProblem}
            normalize={normalizeEnv}
            toBody={(v) => ({ launch: { ...launch, env: parseEnv(v).env } })}
          />
          {secretLike.length > 0 && <NoteRow>{rtText.envSecretLike(secretLike.join("、"))}</NoteRow>}
          <LevelsEditRow rt={rt} probe={probe} />
        </>
      )}
      <AcpModelApiRows rt={rt} env={env} probe={probe} />
      <SecretEnvRow rt={rt} probe={probe} />
    </>
  );
}

/**
 * 服务器上的条目（m7-spec 8.1、13.2）：只有 remote 的三项（程序路径、配置目录、Claude 的"读服务器上的用户设置"），
 * 没有模型接口、密钥。改了重新检测（core 的 runtime.update 按 remote 变了排检测）。
 */
function RemoteConfig({ rt, probe }: { rt: AgentRuntime; probe: ProbeMark }) {
  const remote = remoteOf(rt);
  const readUser = useRuntimeUpdate(rt, probe);
  const kindName = rt.kind === "claude" ? "claude" : "codex";
  const send = (patch: Parameters<typeof remotePatch>[1]) => {
    probe.mark();
    return remotePatch(rt, patch);
  };
  return (
    <>
      <NoteRow>{remoteRtText.noModelApi}</NoteRow>
      <RtTextRow
        rt={rt}
        probe={probe}
        label={remoteRtText.executable}
        hint={remoteRtText.executableHint(kindName)}
        mono
        placeholder={`/usr/local/bin/${kindName}`}
        value={remote.executable ?? ""}
        validate={remotePathProblem}
        toBody={(v) => send({ executable: v.trim() || null })}
      />
      <RtTextRow
        rt={rt}
        probe={probe}
        label={remoteRtText.configDir(rt.kind)}
        hint={remoteRtText.configDirHint(rt.kind)}
        mono
        value={remote.configDir ?? ""}
        validate={remotePathProblem}
        toBody={(v) => send({ configDir: v.trim() || null })}
      />
      {rt.kind === "claude" && (
        <FieldRow label={withSaved(remoteRtText.readUserSettings, readUser.saved)} hint={remoteRtText.readUserSettingsHint} error={readUser.error ? errorMessage(readUser.error) : undefined}>
          <Switch
            checked={remote.readUserSettings === true}
            label={remoteRtText.readUserSettings}
            disabled={readUser.isPending}
            onChange={(on) => {
              readUser.reset();
              probe.mark();
              readUser.send(remotePatch(rt, { readUserSettings: on }));
            }}
          />
        </FieldRow>
      )}
    </>
  );
}

/** 内置轻量助手（D-356～D-363）：定位提醒、沙箱状态、模型配置与单次派活限额。 */
function BuiltinConfig({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  const cfg = builtinConfigOf(rt);
  const sandbox = builtinSandboxNotice(rt);
  const modelSave = useRuntimeUpdate(rt, probe);
  const [providerDraft, setProviderDraft] = useState(cfg.model?.provider ?? "");
  const [modelIdDraft, setModelIdDraft] = useState(cfg.model?.modelId ?? "");
  const [modelProblem, setModelProblem] = useState<string | null>(null);
  const providerListId = useId();
  const providerVal = cfg.model?.provider ?? "";
  const modelIdVal = cfg.model?.modelId ?? "";

  useEffect(() => {
    setProviderDraft(providerVal);
    setModelIdDraft(modelIdVal);
    setModelProblem(null);
  }, [providerVal, modelIdVal]);

  const commitModelIdentity = (nextProvider: string, nextModelId: string) => {
    const p = nextProvider.trim();
    const m = nextModelId.trim();
    if (p === providerVal && m === modelIdVal) {
      setModelProblem(null);
      return;
    }
    if ((p && !m) || (!p && m)) {
      setModelProblem(rtText.builtinNeedProviderAndModel);
      return;
    }
    setModelProblem(null);
    modelSave.reset();
    modelSave.send({ builtin: builtinModelPatch(cfg, { provider: p, modelId: m }) });
  };

  const providers = env.settings?.providers ?? [];

  return (
    <>
      <NoteRow>{rtText.builtinRoleNotice}</NoteRow>
      <NoteRow danger={!sandbox.available}>{sandbox.text}</NoteRow>
      <FieldRow
        label={withSaved(rtText.builtinProvider, modelSave.saved)}
        hint={rtText.builtinProviderHint}
        error={modelProblem ?? (modelSave.error ? errorMessage(modelSave.error) : undefined)}
      >
        <input
          className="input set-text mono"
          value={providerDraft}
          placeholder="openai"
          list={providers.length > 0 ? providerListId : undefined}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setProviderDraft(e.target.value);
            setModelProblem(null);
            if (modelSave.error) modelSave.reset();
          }}
          onBlur={() => commitModelIdentity(providerDraft, modelIdDraft)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitModelIdentity(providerDraft, modelIdDraft);
            }
          }}
        />
        {providers.length > 0 && (
          <datalist id={providerListId}>
            {providers.map((p) => (
              <option key={p.provider} value={p.provider} />
            ))}
          </datalist>
        )}
      </FieldRow>
      <FieldRow label={rtText.builtinModelId} hint={rtText.builtinModelIdHint}>
        <input
          className="input set-text mono"
          value={modelIdDraft}
          placeholder="gpt-4o-mini"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setModelIdDraft(e.target.value);
            setModelProblem(null);
            if (modelSave.error) modelSave.reset();
          }}
          onBlur={() => commitModelIdentity(providerDraft, modelIdDraft)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitModelIdentity(providerDraft, modelIdDraft);
            }
          }}
        />
      </FieldRow>
      {cfg.model && (
        <>
          <RtTextRow
            rt={rt}
            probe={probe}
            label={rtText.builtinSecret}
            hint={rtText.builtinSecretHint}
            value={cfg.model.apiKeySecret ?? ""}
            mono
            list={env.secretListId}
            placeholder={rtText.secretPlaceholder}
            validate={(name) => (name !== "" && !secretNameOk(name) ? rtText.secretBad : null)}
            toBody={(name) => ({ builtin: builtinModelPatch(cfg, { apiKeySecret: name || null }) })}
          />
          <RtTextRow
            rt={rt}
            probe={probe}
            label={rtText.builtinBaseUrl}
            hint={rtText.builtinBaseUrlHint}
            value={cfg.model.baseUrl ?? ""}
            mono
            placeholder="https://"
            toBody={(v) => ({ builtin: builtinModelPatch(cfg, { baseUrl: v || null }) })}
          />
          <RtTextRow
            rt={rt}
            probe={probe}
            label={rtText.builtinContextWindow}
            hint={rtText.builtinContextWindowHint}
            value={cfg.model.contextWindow !== null ? String(cfg.model.contextWindow) : ""}
            mono
            placeholder="128000"
            validate={(v) => builtinPositiveIntProblem(v, 1024, 10_000_000, rtText.builtinContextWindow, true)}
            toBody={(v) => ({ builtin: builtinModelPatch(cfg, { contextWindow: v ? Number(v) : null }) })}
          />
        </>
      )}
      <RtTextRow
        rt={rt}
        probe={probe}
        label={rtText.builtinMaxRequests}
        hint={rtText.builtinMaxRequestsHint}
        value={String(cfg.maxModelRequests)}
        mono
        validate={(v) => builtinPositiveIntProblem(v, 1, 500, rtText.builtinMaxRequests)}
        toBody={(v) => ({ builtin: { ...cfg, maxModelRequests: Number(v) } })}
      />
      <RtTextRow
        rt={rt}
        probe={probe}
        label={rtText.builtinMaxDuration}
        hint={rtText.builtinMaxDurationHint}
        value={String(cfg.maxDurationMin)}
        mono
        validate={(v) => builtinPositiveIntProblem(v, 1, 240, rtText.builtinMaxDuration)}
        toBody={(v) => ({ builtin: { ...cfg, maxDurationMin: Number(v) } })}
      />
    </>
  );
}

function ConfigRows({ rt, env, probe }: { rt: AgentRuntime; env: RuntimeCardEnv; probe: ProbeMark }) {
  if (isRemoteRuntime(rt)) return <RemoteConfig rt={rt} probe={probe} />;
  if (rt.kind === "codex") return <CodexConfig env={env} />;
  if (rt.kind === "builtin") return <BuiltinConfig rt={rt} env={env} probe={probe} />;
  if (rt.kind === "claude") return <ClaudeConfig rt={rt} env={env} probe={probe} />;
  if (rt.kind === "antigravity") return <AntigravityConfig rt={rt} env={env} probe={probe} />;
  if (isDeepseekHarness(rt)) return <DshConfig rt={rt} env={env} probe={probe} />;
  return <AcpConfig rt={rt} env={env} probe={probe} />;
}

// ---------- 卡片 ----------

export function RuntimeCard({ rt, env, open }: { rt: AgentRuntime; env: RuntimeCardEnv; open?: { levels?: boolean; config?: boolean } }) {
  const probe = useProbeMark(rt);
  const install = useRuntimeInstall(rt.id);
  const enable = useRuntimeUpdate(rt, probe);
  const probeCmd = useCommand(() => runtimeCommands.probe(rt.id), { invalidate: () => [qk.runtimes()] });
  const remove = useCommand(() => runtimeCommands.remove(rt.id), {
    invalidate: () => [qk.runtimes(), qk.system()],
    onSuccess: () => setRemoving(false),
  });
  const [removing, setRemoving] = useState(false);
  const [showLevels, setShowLevels] = useState(!!open?.levels);
  const route = useRoute();
  const selectedBySuggestion = route.page === "settings" && route.section === "runtimes" && route.itemId === rt.id;
  const [showConfig, setShowConfig] = useState(!!open?.config || selectedBySuggestion);
  const selectedNotice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (selectedBySuggestion) {
      selectedNotice.current?.focus({ preventScroll: true });
      selectedNotice.current?.scrollIntoView({ block: "center" });
    }
  }, [selectedBySuggestion]);
  useEffect(() => { if (selectedBySuggestion) setShowConfig(true); }, [selectedBySuggestion]);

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
  const tag = kindTag(rt);
  // 内置的不能删；服务器上的条目删服务器时一起删（m7-spec 8.1），这里只能停用
  const removable = rt.source !== "builtin" && !isRemoteRuntime(rt);
  const action = installing ? "install" : headerAction(rt);
  const busy = probe.probing || probeCmd.isPending || installing;
  const headError = enable.error ?? probeCmd.error;
  const runProbe = () => {
    enable.reset();
    probe.mark();
    probeCmd.mutate(undefined, { onError: () => probe.clear() });
  };

  return (
    <FormRows className="rt-card">
      {selectedBySuggestion && <p role="status" tabIndex={-1} ref={selectedNotice}>已定位到 {rt.name} 的更多设置。</p>}
      <BuiltinSuggestionDraft rt={rt} />
      <div className="set-row rt-head">
        <div className="lab">
          <div className="rt-title">
            <span className="set-card-title" title={rt.name}>
              {rt.name}
            </span>
            {tag && <Tag>{tag}</Tag>}
          </div>
          <StatusLine rt={rt} probing={probe.probing} env={env} />
        </div>
        <div className="set-row-actions rt-actions">
          {action === "install" && (
            <Button size="sm" disabled={installing} onClick={() => void install.start(false)}>
              {installing ? rtText.installing : rtText.install}
            </Button>
          )}
          {action === "probe" && (
            <Button size="sm" disabled={busy} onClick={runProbe}>
              {probeLabel(rt)}
            </Button>
          )}
          <Menu
            size="sm"
            label={rtText.menu(rt.name)}
            items={[
              { label: probeLabel(rt), icon: "activity", disabled: busy, onSelect: runProbe },
              removable && "separator",
              removable && {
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
          <Switch
            checked={rt.enabled}
            label={rtText.enabledLabel(rt.name)}
            disabled={enable.isPending}
            onChange={(enabled) => {
              probeCmd.reset();
              enable.send({ enabled });
              // 启用前要选好密钥：没选的直接把"更多设置"打开（服务端的说明照样写在上面）
              if (enabled && needsSecret(rt)) setShowConfig(true);
            }}
          />
        </div>
      </div>
      <ErrorRow error={headError} />
      {failed && <NoteRow danger>{failed.startsWith(rtText.installFailed) ? failed : `${rtText.installFailed}：${failed}`}</NoteRow>}
      {attention && <NoteRow danger={rt.status.state === "error"}>{attention}</NoteRow>}
      {loginOnFace(rt) && <LoginRow rt={rt} env={env} probe={probe} />}
      {rt.enabled && realKeyInEnv(rt) && <ProxyOffNote rt={rt} />}
      {showModelRow(rt) && <ModelRow rt={rt} env={env} probe={probe} />}
      {showDotToolCheck(rt) && <DotToolCheckRow rt={rt} probing={probe.probing} busy={busy} />}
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
