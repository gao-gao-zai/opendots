// SPDX-License-Identifier: GPL-3.0-or-later
// 解锁卡片（m5-spec 9.9～9.11）：口令模式下启动是锁着的，网页先显示这张卡片。
// - 口令框（current-password，密码管理器能填）、解锁按钮、已经错了几次、还要等几秒（按服务端回的 retryAfterMs 倒数，到了才能再点）；
// - "忘了口令？"：写明没有后门、丢的只是已保存的密钥，输入确认文字"放弃 N 个密钥"、选新的模式（默认，或者设一个新口令），
//   POST /vault/reset 后从新的主密钥接着启动；
// - "先只看看"：进只读模式（App.tsx 顶上一条横幅，会提交命令的按钮置灰）。
// 解锁、重置成功后关口先是 maintenance（接着启动），再变成 open：gate.ts 每秒查 GET /system，打开了整个网页重新拉。
import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { VaultMode } from "@opendots/contracts";
import { ApiRequestError } from "../../api/client.ts";
import { useResetVault, useUnlockVault, useVault, vaultRetryOf } from "../../api/vault.ts";
import type { VaultInfo } from "../../api/vault.ts";
import { Button } from "../../components/Button.tsx";
import { BrandMark } from "../../components/icons.tsx";
import { Card } from "../../components/Layout.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { useCountdown } from "../../lib/useCountdown.ts";
import { VaultError } from "../settings/VaultSettings.tsx";
import {
  newPassphraseOk,
  newPassphraseProblem,
  passphraseErrorText,
  resetConfirmText,
  resetExplain,
  retryAfterOf,
  vaultText,
  waitText,
} from "../settings/vault.ts";
import { ReadOnlyContext } from "../../lib/readOnly.ts";
import { MachineLinkBanner } from "../../components/MachineBanner.tsx";
import { PlatformPauseBanner } from "../../components/PlatformPause.tsx";
import { readOnlyChosen } from "./gate.ts";

export const unlockText = {
  title: "OpenDots 已锁定",
  body: "已保存的密钥用你的口令加密了。输入口令解锁后，Dot、Agent 和定时任务才会接着跑。",
  unlock: "解锁",
  unlocking: "正在解锁……",
  forgot: "忘了口令？",
  peek: "先只看看",
  peekHint: "只读：能看 Dot、任务单、Agent 的记录，不能发消息、不能改设置。",
  started: "已解锁，正在接着启动……",
  banner: "已锁定：Dot 和 Agent 都没在跑，解锁后接着跑。",
  resetTitle: "忘了口令",
  resetGo: "放弃这些密钥，重新开始",
  back: "返回",
} as const;

/** 已经错了几次、还要等几秒（9.10）。 */
export function attemptsLine(failedAttempts: number, waitMs: number): string | null {
  const parts: string[] = [];
  if (failedAttempts > 0) parts.push(`已经错了 ${failedAttempts} 次`);
  if (waitMs > 0) parts.push(`${waitText(waitMs)}后才能再试`);
  return parts.length ? parts.join("，") : null;
}

/**
 * 解锁卡片上口令框下面那一行：口令错写"口令不对"加上错了几次、还要等几秒（按服务端回的时间倒数）；正在核对的写稍后再试；
 * 别的错误返回 "error"（照服务端的说法显示）；什么都没有为 null。
 */
export function unlockStatus(error: unknown, failedAttempts: number, waitMs: number): string | "error" | null {
  const line = attemptsLine(failedAttempts, waitMs);
  if (error && !vaultRetryOf(error)) return "error";
  if (error instanceof ApiRequestError && error.code === "wrong_passphrase") return line ? `口令不对：${line}` : "口令不对";
  if (error && !line) return passphraseErrorText(error);
  return line;
}

function UnlockForm({ v, onForgot }: { v: VaultInfo; onForgot: () => void }) {
  const vault = useVault();
  const unlock = useUnlockVault();
  const [pass, setPass] = useState("");
  // 还要等：GET /vault 里的和最近一次错误里的，取大的；每次重新拿到都从头倒数
  const wait = useCountdown(retryAfterOf(v, unlock.error), `${vault.dataUpdatedAt}/${unlock.failureCount}/${unlock.submittedAt}`);
  const retry = vaultRetryOf(unlock.error);
  const failed = Math.max(v.failedAttempts, retry?.failedAttempts ?? 0);
  const done = unlock.isSuccess;
  const status = unlockStatus(unlock.error, failed, wait);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!pass || wait > 0 || unlock.isPending) return;
    unlock.mutate(pass, { onSuccess: () => setPass("") });
  };
  return (
    <form className="unlock-form" onSubmit={submit}>
      <label className="field">
        <span>口令</span>
        <input
          type="password"
          autoComplete="current-password"
          autoFocus
          value={pass}
          disabled={done}
          onChange={(e) => setPass(e.target.value)}
        />
      </label>
      {done ? (
        <p className="unlock-ok">{unlockText.started}</p>
      ) : status === "error" ? (
        <VaultError error={unlock.error} />
      ) : (
        status && (
          <p className="unlock-wait" role="alert">
            {status}
          </p>
        )
      )}
      <div className="unlock-actions">
        <Button type="submit" variant="primary" disabled={!pass || wait > 0 || unlock.isPending || done}>
          {unlock.isPending ? unlockText.unlocking : wait > 0 ? `${waitText(wait)}后再试` : unlockText.unlock}
        </Button>
        <button type="button" className="link" onClick={onForgot}>
          {unlockText.forgot}
        </button>
      </div>
    </form>
  );
}

/** 忘了口令（9.11）：放弃已保存的密钥，选新的模式重新开始。只能在锁定时做。 */
export function ResetForm({ v, onBack }: { v: VaultInfo; onBack: () => void }) {
  const reset = useResetVault();
  const [confirm, setConfirm] = useState("");
  const [mode, setMode] = useState<VaultMode>("default");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const expected = resetConfirmText(v.secretCount);
  const confirmOk = confirm.trim() === expected;
  const passOk = mode === "default" || newPassphraseOk(a, b);
  const problem = mode === "passphrase" ? newPassphraseProblem(a, b) : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!confirmOk || !passOk || reset.isPending) return;
    reset.mutate({ confirmText: confirm.trim(), mode, ...(mode === "passphrase" ? { passphrase: a } : {}) });
  };
  if (reset.isSuccess) return <p className="unlock-ok">已经重新开始，正在接着启动……收件箱里会列出要重新录入的密钥。</p>;
  return (
    <form className="unlock-form" onSubmit={submit}>
      <p>{resetExplain(v.secretCount)}</p>
      <p>出路是放弃已保存的密钥，用一把新的主密钥重新开始。之后收件箱会列出哪些模型提供方、外部智能体条目、信息搜集设置用到了这些密钥，要重新录入。</p>
      <label className="field">
        <span>输入“{expected}”确认</span>
        <input type="text" autoComplete="off" spellCheck={false} value={confirm} placeholder={expected} onChange={(e) => setConfirm(e.target.value)} />
      </label>
      <div className="choice" role="radiogroup" aria-label="新的模式">
        <label>
          <input type="radio" name="reset-mode" checked={mode === "default"} onChange={() => setMode("default")} />
          <span>
            默认模式
            <br />
            <small className="muted">主密钥以明文存放，以后启动不用输口令。</small>
          </span>
        </label>
        <label>
          <input type="radio" name="reset-mode" checked={mode === "passphrase"} onChange={() => setMode("passphrase")} />
          <span>
            设一个新口令
            <br />
            <small className="muted">还是口令模式，以后每次启动都要输新口令。</small>
          </span>
        </label>
      </div>
      {mode === "passphrase" && (
        <>
          <label className="field">
            <span>新口令</span>
            <input type="password" autoComplete="new-password" value={a} onChange={(e) => setA(e.target.value)} />
            <small>{vaultText.passHint}</small>
          </label>
          <label className="field">
            <span>再输一遍新口令</span>
            <input type="password" autoComplete="new-password" value={b} onChange={(e) => setB(e.target.value)} />
          </label>
          {problem && <p className="vault-problem">{problem}</p>}
        </>
      )}
      <VaultError error={reset.error} />
      <div className="unlock-actions">
        <Button type="submit" variant="danger" disabled={!confirmOk || !passOk || reset.isPending}>
          {reset.isPending ? "正在重新开始……" : unlockText.resetGo}
        </Button>
        <button type="button" className="link" onClick={onBack}>
          {unlockText.back}
        </button>
      </div>
    </form>
  );
}

export function UnlockGate() {
  const vault = useVault();
  const [forgot, setForgot] = useState(false);
  const v = vault.data;
  return (
    <div className="gate">
      <Card className="unlock-card">
        <h1>
          <BrandMark />
          {forgot ? unlockText.resetTitle : unlockText.title}
        </h1>
        {!v ? (
          vault.error ? (
            <ErrorBox error={vault.error} />
          ) : (
            <Loading />
          )
        ) : forgot ? (
          <ResetForm v={v} onBack={() => setForgot(false)} />
        ) : (
          <>
            <p>{unlockText.body}</p>
            <UnlockForm v={v} onForgot={() => setForgot(true)} />
            <div className="unlock-peek">
              <Button size="sm" onClick={() => readOnlyChosen.set(true)}>
                {unlockText.peek}
              </Button>
              <span className="small muted">{unlockText.peekHint}</span>
            </div>
            <p className="small muted">{vaultText.offline}</p>
          </>
        )}
      </Card>
    </div>
  );
}

/** 只读横幅（9.9）：先只看看时在主区顶上，点"解锁"回到解锁卡片。 */
export function ReadOnlyBanner() {
  return (
    <div className="ro-banner" role="status">
      <span className="st st-wait" aria-hidden="true" />
      <span className="ro-text">{unlockText.banner}</span>
      <Button size="sm" variant="primary" onClick={() => readOnlyChosen.set(false)}>
        {unlockText.unlock}
      </Button>
    </div>
  );
}

/**
 * 主区：顶上是横幅（只读时一条只读横幅；全局暂停时一条暂停横幅，m6-spec 10.2），下面是页面。
 * 只读时页面放在只读的上下文里（审查 F-03）：会提交命令的按钮、开关、菜单项、发消息置灰（lib/readOnly.ts），
 * 筛选、搜索、展开、标签切换这些只是看的照常能用；链接照常能点。暂停横幅的"继续"也在只读的上下文里。
 * 结构不随横幅变（横幅只占 .main-banners 里的位置）：暂停、继续时页面不会重新挂载，输入框里没发的字、滚动位置都还在。
 */
export function GatedMain({ readOnly, children }: { readOnly: boolean; children: ReactNode }) {
  return (
    <main className={`main${readOnly ? " is-readonly" : ""}`}>
      <div className="main-banners">
        {/* 只读横幅的"解锁"不在只读的上下文里：它就是出路 */}
        {readOnly && <ReadOnlyBanner />}
        <ReadOnlyContext.Provider value={readOnly}>
          <PlatformPauseBanner />
        </ReadOnlyContext.Provider>
        {/* 里程碑 7（m7-spec 2.6）：机器连不上、上面有 Agent 停下时 */}
        <MachineLinkBanner />
      </div>
      <div className="main-scope">
        <ReadOnlyContext.Provider value={readOnly}>{children}</ReadOnlyContext.Provider>
      </div>
    </main>
  );
}
