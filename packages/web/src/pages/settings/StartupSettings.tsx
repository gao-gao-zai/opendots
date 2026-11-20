// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 常规里马上生效的两节（m6-spec 10.2）：
// - 全局暂停（4.7）："暂停所有工作"按钮，和托盘是同一个命令，按钮旁写点下去会怎样；暂停着时换成横幅上的那句和"继续"。
//   下面一条：要马上停下 Codex、dsh 还在跑的命令，到 Agent 页点"停止"。
// - 启动和托盘（6.2、6.3、6.5、6.6）：登录时启动的状态和开关（状态由服务按托盘报的注册表事实判断，GET、POST /autostart）、
//   口令模式下的说明、压缩包版按自启的状态写删文件夹、挪文件夹的说明、没有托盘时"在终端里运行时，托盘和自启不可用"。
// 两节都不是设置表单的一部分，不进"保存"。
// 只读模式（锁定后"先只看看"）：全局暂停的按钮照常置灰（命令锁定时回 423）；自启的开关和按钮不置灰：/autostart 不是命令、
// 不用密钥，锁着时也能用（10.1），托盘菜单锁着时也能点（m5-spec 9.9 只要求会提交命令的置灰）。
import { Fragment } from "react";
import type { AutostartAction, AutostartInfo } from "@opendots/contracts";
import { useAutostart, useSetAutostart } from "../../api/autostart.ts";
import { useSystem } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { Switch } from "../../components/Controls.tsx";
import { FieldRow, FormRows } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { pauseOf, pauseText, usePlatformPauseCommands } from "../../components/PlatformPause.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { ReadOnlyContext } from "../../lib/readOnly.ts";
import { autostartView, startupText, switchAction, trayConnected, zipNotes } from "./startup.ts";

// ---------- 全局暂停 ----------

export interface PlatformPauseViewProps {
  paused: boolean;
  pending: boolean;
  error: unknown;
  onPause: () => void;
  onResume: () => void;
}

/** 一行：左边是那句话（暂停着是横幅上的原话），右边是按钮。 */
export function PlatformPauseView({ paused, pending, error, onPause, onResume }: PlatformPauseViewProps) {
  return (
    <Section title={pauseText.section}>
      <FormRows>
        <FieldRow label={paused ? pauseText.banner : pauseText.before} hint={pauseText.stopHint}>
          {paused ? (
            <Button variant="primary" disabled={pending} onClick={onResume}>
              {pending ? pauseText.resuming : pauseText.resume}
            </Button>
          ) : (
            <Button disabled={pending} onClick={onPause}>
              {pending ? pauseText.pausing : pauseText.pause}
            </Button>
          )}
        </FieldRow>
      </FormRows>
      <ErrorBox error={error} />
    </Section>
  );
}

/** 老的后台没有 paused（还没拿到 GET /system 也一样）：不显示这一节。 */
export function PlatformPauseSection() {
  const system = useSystem();
  const paused = pauseOf(system.data);
  const { pause, resume, runPause, runResume } = usePlatformPauseCommands(paused);
  if (paused === undefined) return null;
  const on = paused !== null;
  const m = on ? resume : pause;
  return <PlatformPauseView paused={on} pending={m.isPending} error={m.error} onPause={runPause} onResume={runResume} />;
}

// ---------- 启动和托盘 ----------

export interface StartupViewProps {
  /** GET /system 的 tray.connected。 */
  trayConnected: boolean;
  /** 压缩包版才有的、看自启状态的说明（startup.ts 的 zipNotes）。 */
  zipNotes: readonly string[];
  /** GET /autostart；还没拿到为 undefined。 */
  info: AutostartInfo | undefined;
  /** GET /autostart 的错误。 */
  loadError: unknown;
  /** 正在改（POST /autostart）。 */
  pending: boolean;
  /** 正在问托盘（GET /autostart 在飞，包括"再问一次"）。 */
  checking: boolean;
  /** 改的错误（409 这个动作现在做不了、托盘没改成）。 */
  error: unknown;
  onApply: (action: AutostartAction) => void;
  /** 再问一次托盘（重新 GET /autostart）。 */
  onRetry: () => void;
}

export interface AutostartControlProps {
  info: AutostartInfo | undefined;
  tray: boolean;
  pending: boolean;
  checking: boolean;
  onApply: (a: AutostartAction) => void;
  onRetry: () => void;
}

/**
 * "登录时启动"那一行右边：开关，或者一句说明加一个按钮，或者只有一句说明（托盘连着时加"再问一次"）；下面是服务给的说明。
 * 只读模式下也能点（ReadOnlyContext 换成 false，和只读横幅的"解锁"一样）：见文件头。
 */
export function AutostartControlView({ info, tray, pending, checking, onApply, onRetry }: AutostartControlProps) {
  if (!info) return <span className="autostart-note">{startupText.checking}</span>;
  const { control, limitNote } = autostartView(info, tray);
  return (
    <ReadOnlyContext.Provider value={false}>
      {control.kind === "switch" ? (
        <Switch checked={control.on} onChange={(next) => onApply(switchAction(next))} label={startupText.autostart} disabled={pending} />
      ) : control.kind === "action" ? (
        <div className="autostart-ctl">
          <span className="autostart-note">{control.note}</span>
          <Button size="sm" disabled={pending} onClick={() => onApply(control.action)}>
            {pending ? startupText.applying : control.label}
          </Button>
        </div>
      ) : control.retry ? (
        <div className="autostart-ctl">
          <span className="autostart-note">{control.note}</span>
          <Button size="sm" disabled={checking} onClick={onRetry}>
            {checking ? startupText.checking : startupText.retry}
          </Button>
        </div>
      ) : (
        <span className="autostart-note">{control.note}</span>
      )}
      {limitNote && <div className="autostart-limit">{limitNote}</div>}
    </ReadOnlyContext.Provider>
  );
}

export function StartupView({ trayConnected: tray, zipNotes: zip, info, loadError, pending, checking, error, onApply, onRetry }: StartupViewProps) {
  const hint = (
    <>
      {startupText.passphraseNote}
      {zip.map((s) => (
        <Fragment key={s}>
          <br />
          {s}
        </Fragment>
      ))}
    </>
  );
  return (
    <Section title={startupText.section} desc={tray ? undefined : startupText.noTray}>
      <FormRows>
        <FieldRow label={startupText.autostart} hint={hint} className="autostart-row">
          {loadError && !info ? null : <AutostartControlView info={info} tray={tray} pending={pending} checking={checking} onApply={onApply} onRetry={onRetry} />}
        </FieldRow>
      </FormRows>
      <ErrorBox error={error ?? loadError} />
    </Section>
  );
}

export function StartupSection() {
  const system = useSystem();
  const autostart = useAutostart();
  const set = useSetAutostart();
  return (
    <StartupView
      trayConnected={trayConnected(system.data)}
      zipNotes={zipNotes(system.data?.install, autostart.data?.status)}
      info={autostart.data}
      loadError={autostart.error}
      pending={set.isPending}
      checking={autostart.isFetching}
      error={set.error}
      onApply={(action) => set.mutate(action)}
      onRetry={() => void autostart.refetch()}
    />
  );
}
