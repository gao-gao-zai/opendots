// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 快捷键（D-278）：所有能改的快捷键，分输入框、界面、跳转三组。每个动作一行：现在的键（每个带 ×）、没键时"未设置"、
// "添加"，和默认不一样时"恢复默认"；最下面"全部恢复默认"（先确认）。
// 只存在这个浏览器里（lib/keybindings.ts），改了马上生效，没有保存条（和"常规"里的外观一样）。
// 点"添加"开始录键：下一个不只是修饰键的按键就是新键。Esc 也能录，所以取消是点"取消"或焦点移走，不是 Esc；
// 单按 Tab、Shift+Tab 照常移走焦点（等于取消）。不收的键写在那一行下面、接着录；已经给了别的动作的停下来问"改用在这里"。
// 一行恢复默认时默认键已经给了别的动作，也这样问。
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button, IconButton, buttonClass } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { FieldRow, FormRows } from "../../components/fields.tsx";
import { Icon } from "../../components/icons.tsx";
import { Section } from "../../components/Layout.tsx";
import { kbText, t } from "../../i18n/zh.ts";
import {
  ACTION_GROUPS,
  KEY_ACTIONS,
  RECORDER_IDLE,
  actionOf,
  beginRecording,
  capturesKey,
  currentKeybindings,
  currentPlatform,
  differsFromDefault,
  formatBinding,
  keyInputOf,
  recorderStep,
  setKeybindingOverrides,
  shownBindings,
  takenKeys,
  useKeybindings,
} from "../../lib/keybindings.ts";
import type { KeyAction, Overrides, Platform, RecorderEvent, RecorderState } from "../../lib/keybindings.ts";

/** 录键的一步，返回之后的状态。 */
type Dispatch = (ev: RecorderEvent) => RecorderState;

export function ShortcutsSettings() {
  const { overrides } = useKeybindings();
  const platform = currentPlatform();
  const [recorder, setRecorder] = useState<RecorderState>(RECORDER_IDLE);
  // 最新的录键状态：焦点移走（取消）可能紧跟在一次按键后面，那时还没重画
  const latest = useRef(recorder);
  const recording = recorder.recording !== null;
  // 录键时全局快捷键先不响应
  useEffect(() => (recording ? beginRecording() : undefined), [recording]);
  const dispatch = useCallback<Dispatch>(
    (ev) => {
      const before = currentKeybindings().overrides;
      const r = recorderStep(latest.current, ev, before, platform);
      latest.current = r.state;
      setRecorder(r.state);
      if (r.overrides !== before) setKeybindingOverrides(r.overrides);
      return r.state;
    },
    [platform],
  );
  return <ShortcutsView overrides={overrides} platform={platform} recorder={recorder} dispatch={dispatch} />;
}

/** 整页（不碰存储，测试直接给改动和录键状态）。 */
export function ShortcutsView({
  overrides,
  platform,
  recorder,
  dispatch,
}: {
  overrides: Overrides;
  platform: Platform;
  recorder: RecorderState;
  dispatch: Dispatch;
}) {
  const [confirm, setConfirm] = useState(false);
  const changed = KEY_ACTIONS.some((a) => differsFromDefault(overrides, a.id, platform));
  return (
    <div className="kb-page">
      <p className="set-note kb-lead">{kbText.lead}</p>
      {ACTION_GROUPS.map((g) => (
        <Section key={g} title={kbText.groups[g]}>
          <FormRows>
            {KEY_ACTIONS.filter((a) => a.group === g).map((a) => (
              <ShortcutRow key={a.id} action={a} overrides={overrides} platform={platform} recorder={recorder} dispatch={dispatch} />
            ))}
          </FormRows>
        </Section>
      ))}
      <div className="kb-foot">
        <Button disabled={!changed} onClick={() => setConfirm(true)}>
          {kbText.resetAll}
        </Button>
      </div>
      <ConfirmDialog
        open={confirm}
        title={kbText.resetAllTitle}
        confirmLabel={kbText.reset}
        confirmVariant="primary"
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          dispatch({ type: "resetAll" });
        }}
      >
        <p>{kbText.resetAllBody}</p>
      </ConfirmDialog>
    </div>
  );
}

function ShortcutRow({
  action,
  overrides,
  platform,
  recorder,
  dispatch,
}: {
  action: KeyAction;
  overrides: Overrides;
  platform: Platform;
  recorder: RecorderState;
  dispatch: Dispatch;
}) {
  const id = action.id;
  const keys = shownBindings(overrides, id, platform);
  const recording = recorder.recording === id;
  const refused = recording ? recorder.refused : null;
  const conflict = recorder.conflict?.id === id ? recorder.conflict : null;
  const errorId = `${useId()}-e`;
  const addRef = useRef<HTMLButtonElement>(null);
  // 按键录完（加上了、不理、问冲突）以后录键框没了：焦点还给"添加"，不丢在 body 上
  const refocus = useRef(false);
  useEffect(() => {
    if (recording || !refocus.current) return;
    refocus.current = false;
    addRef.current?.focus();
  }, [recording]);
  return (
    <FieldRow label={action.label} error={refused} errorId={errorId} className="kb-row">
      <div className="kb-keys" role="group" aria-label={kbText.keysOf(action.label)} data-kb-action={id}>
        {keys.map((b) => {
          const label = formatBinding(b, platform);
          return (
            <span key={b} className="kb-chip">
              <kbd>{label}</kbd>
              <IconButton icon="x" size="sm" label={kbText.remove(label)} onClick={() => dispatch({ type: "remove", id, binding: b })} />
            </span>
          );
        })}
        {keys.length === 0 && !recording && <span className="kb-none">{kbText.none}</span>}
        {/* 添加（或录键框）和恢复默认不折开；恢复默认占一个固定的位置，没有时空着，各行的"添加"上下对齐 */}
        <span className="kb-tail">
          {recording ? (
            <>
              <input
                className="input kb-capture"
                readOnly
                autoFocus
                placeholder={kbText.capture}
                aria-label={`${action.label}：${kbText.capture}`}
                aria-invalid={refused ? true : undefined}
                aria-describedby={refused ? errorId : undefined}
                onKeyDown={(e) => {
                  const input = keyInputOf(e);
                  if (!capturesKey(input)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (dispatch({ type: "key", input }).recording === null) refocus.current = true;
                }}
                onBlur={() => dispatch({ type: "cancel" })}
              />
              <Button size="sm" variant="ghost" onClick={() => dispatch({ type: "cancel" })}>
                {t.common.cancel}
              </Button>
            </>
          ) : (
            <button ref={addRef} type="button" className={buttonClass("outline", "sm", "kb-add")} onClick={() => dispatch({ type: "start", id })}>
              <Icon name="plus" size="sm" />
              {kbText.add}
            </button>
          )}
          <span className="kb-reset">
            {differsFromDefault(overrides, id, platform) && (
              <Button size="sm" variant="ghost" onClick={() => dispatch({ type: "reset", id })}>
                {kbText.reset}
              </Button>
            )}
          </span>
        </span>
      </div>
      {conflict && (
        <div className="kb-conflict" role="status">
          {takenKeys(conflict).map((k) => (
            <span key={k.binding} className="kb-conflict-msg">
              <kbd className="kb-key">{formatBinding(k.binding, platform)}</kbd>
              {kbText.usedBy(actionOf(k.otherId).label)}
            </span>
          ))}
          <Button size="sm" onClick={() => dispatch({ type: "moveHere" })}>
            {kbText.moveHere}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => dispatch({ type: "keepThere" })}>
            {t.common.cancel}
          </Button>
        </div>
      )}
    </FieldRow>
  );
}
