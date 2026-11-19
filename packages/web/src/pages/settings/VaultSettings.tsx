// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 密钥库（m5-spec 第 9 节、11.2）：现在的模式、主密钥文件、Argon2 参数、上次启动的口令错误次数、这个 Node 支不支持 Argon2；
// 四个按钮"切到口令模式""改口令""切回默认模式""轮换主密钥"，各一个对话框（不能点的置灰写原因）；切到口令模式以后列出
// "还没到服务商那里换的密钥"；页底第 9.12 节的表。纯逻辑和文字在 vault.ts。
import { useState } from "react";
import type { ReactNode } from "react";
import { useChangePassphrase, useDisablePassphrase, useEnablePassphrase, useRotateVault, useVault, vaultRetryOf } from "../../api/vault.ts";
import type { VaultInfo } from "../../api/vault.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { CheckField, FieldRow, FormRows, TextField } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { Tag } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { InfoRow } from "./SystemInfoSection.tsx";
import {
  VAULT_ACTIONS,
  VAULT_HONEST,
  actionText,
  argon2Text,
  enableReplaceText,
  kdfText,
  lastAttemptsText,
  modeDesc,
  modeText,
  newPassphraseOk,
  newPassphraseProblem,
  passphraseErrorText,
  RENAME_PENDING_NOTICE,
  rotateLeakText,
  vaultActionState,
  vaultText,
} from "./vault.ts";
import type { VaultAction } from "./vault.ts";

/** 口令错、还要等写成一句话；别的错误照常显示。 */
export function VaultError({ error }: { error: unknown }) {
  if (!error) return null;
  if (vaultRetryOf(error)) {
    return (
      <div className="error-box" role="alert">
        {passphraseErrorText(error)}
      </div>
    );
  }
  return <ErrorBox error={error} />;
}

/** 口令框：autocomplete 让密码管理器能填（新口令 new-password，现在的口令 current-password，9.4）。 */
function PassField({ label, hint, value, onChange, current }: { label: string; hint?: ReactNode; value: string; onChange: (v: string) => void; current?: boolean }) {
  return <TextField label={label} hint={hint} type="password" autoComplete={current ? "current-password" : "new-password"} value={value} onChange={onChange} />;
}

/** 新口令输两遍，下面一行写哪里不合要求。 */
function NewPassFields({ first, second, onFirst, onSecond }: { first: string; second: string; onFirst: (v: string) => void; onSecond: (v: string) => void }) {
  const problem = newPassphraseProblem(first, second);
  return (
    <>
      <PassField label="新口令" hint={vaultText.passHint} value={first} onChange={onFirst} />
      <PassField label="再输一遍新口令" value={second} onChange={onSecond} />
      {problem && <p className="vault-problem">{problem}</p>}
    </>
  );
}

function EnableDialog({ v, onClose }: { v: VaultInfo; onClose: () => void }) {
  const m = useEnablePassphrase();
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  const [ack, setAck] = useState(false);
  return (
    <ConfirmDialog
      open
      title={actionText.enable.label}
      confirmLabel={m.isPending ? "正在切换……" : actionText.enable.label}
      confirmVariant="primary"
      pending={m.isPending}
      confirmDisabled={!newPassphraseOk(a, b) || !ack}
      onCancel={onClose}
      onConfirm={() => m.mutate(a, { onSuccess: onClose })}
    >
      <p>会换一把新的主密钥，把已保存的 {v.secretCount} 个密钥用它重新加密，再用你的口令把主密钥加密后存起来。</p>
      <p>{vaultText.lockedRunNote}</p>
      {enableReplaceText(v.secretCount) && <p>{enableReplaceText(v.secretCount)}</p>}
      <NewPassFields first={a} second={b} onFirst={setA} onSecond={setB} />
      <CheckField label={vaultText.forgetWarn(v.secretCount)} checked={ack} onChange={setAck} />
      <VaultError error={m.error} />
    </ConfirmDialog>
  );
}

function ChangeDialog({ onClose }: { onClose: () => void }) {
  const m = useChangePassphrase();
  const [cur, setCur] = useState("");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  return (
    <ConfirmDialog
      open
      title={actionText.change.label}
      confirmLabel={m.isPending ? "正在核对……" : actionText.change.label}
      confirmVariant="primary"
      pending={m.isPending}
      confirmDisabled={cur === "" || !newPassphraseOk(a, b)}
      onCancel={onClose}
      onConfirm={() => m.mutate({ current: cur, next: a }, { onSuccess: onClose })}
    >
      <p>{actionText.change.desc}</p>
      <PassField label="现在的口令" current value={cur} onChange={setCur} />
      <NewPassFields first={a} second={b} onFirst={setA} onSecond={setB} />
      <VaultError error={m.error} />
    </ConfirmDialog>
  );
}

function DisableDialog({ v, onClose }: { v: VaultInfo; onClose: () => void }) {
  const m = useDisablePassphrase();
  const [cur, setCur] = useState("");
  return (
    <ConfirmDialog
      open
      title={actionText.disable.label}
      confirmLabel={m.isPending ? "正在核对……" : actionText.disable.label}
      pending={m.isPending}
      confirmDisabled={cur === ""}
      onCancel={onClose}
      onConfirm={() => m.mutate(cur, { onSuccess: onClose })}
    >
      <p>
        主密钥会以明文存在 <code>{v.keyFile}</code>，电脑被别人拿到时，密钥就保护不住了。
      </p>
      <p>只有网页会话不够：要输入现在的口令，防止有人拿着你没锁屏的浏览器悄悄关掉保护。</p>
      <PassField label="现在的口令" current value={cur} onChange={setCur} />
      <VaultError error={m.error} />
    </ConfirmDialog>
  );
}

function RotateDialog({ v, onClose }: { v: VaultInfo; onClose: () => void }) {
  const m = useRotateVault();
  const [cur, setCur] = useState("");
  const pass = v.mode === "passphrase";
  return (
    <ConfirmDialog
      open
      title={actionText.rotate.label}
      confirmLabel={m.isPending ? "正在轮换……" : actionText.rotate.label}
      confirmVariant="primary"
      pending={m.isPending}
      confirmDisabled={pass && cur === ""}
      onCancel={onClose}
      onConfirm={() => m.mutate(pass ? cur : undefined, { onSuccess: onClose })}
    >
      <p>
        换一把新的主密钥，把已保存的 {v.secretCount} 个密钥用它重新加密。Dot 和 Agent 不用停。
        {pass ? "新的主密钥用同一个口令加密。" : ""}
      </p>
      <p>{rotateLeakText(v)}</p>
      {pass && <PassField label="现在的口令" current value={cur} onChange={setCur} />}
      <VaultError error={m.error} />
    </ConfirmDialog>
  );
}

function ActionDialog({ action, v, onClose }: { action: VaultAction; v: VaultInfo; onClose: () => void }) {
  switch (action) {
    case "enable":
      return <EnableDialog v={v} onClose={onClose} />;
    case "change":
      return <ChangeDialog onClose={onClose} />;
    case "disable":
      return <DisableDialog v={v} onClose={onClose} />;
    case "rotate":
      return <RotateDialog v={v} onClose={onClose} />;
  }
}

/** 启动时、切换后的提示：上次的切换没有完成、主密钥文件没换成、有解不开的密钥。 */
function VaultNotices({ v }: { v: VaultInfo }) {
  return (
    <>
      {v.notice && <p className="notice">{v.notice}</p>}
      {v.renamePending && <p className="notice">{RENAME_PENDING_NOTICE}</p>}
      {v.undecryptable.length > 0 && (
        <p className="notice danger">
          这些密钥用现在的主密钥解不开：{v.undecryptable.join("、")}。到<a href={links.settings("providers")}>供应商和密钥</a>里删掉或重新录入；之前不能轮换，也不能切到口令模式。
        </p>
      )}
    </>
  );
}

export function VaultSettings() {
  const vault = useVault();
  const [open, setOpen] = useState<VaultAction | null>(null);
  if (vault.isPending) return <Loading />;
  if (vault.error) return <ErrorBox error={vault.error} />;
  const v = vault.data;
  // 口令错误次数只在口令模式下有意义：切回默认模式以后，启动不用输口令（审查 F-10）
  const last = v.mode === "passphrase" ? lastAttemptsText(v.lastUnlockFailedAttempts) : null;
  const kdf = kdfText(v.kdf);
  return (
    <>
      <p className="set-note set-lead">{vaultText.lead}</p>
      <Section title="现在">
        <FormRows>
          <InfoRow k="模式">
            <div>{modeText(v.mode)}</div>
            <div className="muted small">{modeDesc(v)}</div>
          </InfoRow>
          <InfoRow k="主密钥文件">
            <code>{v.keyFile}</code>
          </InfoRow>
          <InfoRow k="已保存的密钥">{v.secretCount} 个</InfoRow>
          {kdf && <InfoRow k="口令推导">{kdf}</InfoRow>}
          <InfoRow k="Argon2">{argon2Text(v.argon2Supported)}</InfoRow>
          {last && <InfoRow k="口令错误">{last}</InfoRow>}
        </FormRows>
        <div className="vault-notices">
          <VaultNotices v={v} />
        </div>
      </Section>
      <Section title="切换" desc="都在这里做，Dot 和 Agent 不用停。同一时刻只做一件。">
        <FormRows>
          {VAULT_ACTIONS.map((a) => {
            const s = vaultActionState(v, a);
            return (
              <FieldRow
                key={a}
                label={actionText[a].label}
                hint={
                  <>
                    {actionText[a].desc}
                    {s.reason && <span className="vault-why">{s.reason}</span>}
                  </>
                }
              >
                <div className="set-row-actions">
                  <Button size="sm" disabled={!s.enabled} onClick={() => setOpen(a)}>
                    {actionText[a].label}
                  </Button>
                </div>
              </FieldRow>
            );
          })}
        </FormRows>
        {v.mode === "passphrase" && <p className="set-note">{vaultText.offline}</p>}
      </Section>
      {v.notReplaced.length + (v.replaced?.length ?? 0) > 0 && (
        <Section title={vaultText.notReplacedTitle} count={v.notReplaced.length} desc={vaultText.notReplacedDesc}>
          <ul className="vault-names">
            {v.notReplaced.map((n) => (
              <li key={n}>
                <code>{n}</code>
              </li>
            ))}
            {(v.replaced ?? []).map((n) => (
              <li key={n} className="is-replaced">
                <code>{n}</code> <Tag>{vaultText.replacedTag}</Tag>
              </li>
            ))}
          </ul>
          <p className="set-note">
            到<a href={links.settings("providers")}>供应商和密钥</a>里更新。
          </p>
        </Section>
      )}
      <Section title={vaultText.honestTitle}>
        <table className="grid tok-honest">
          <thead>
            <tr>
              <th>说法</th>
              <th>实际</th>
            </tr>
          </thead>
          <tbody>
            {VAULT_HONEST.map(([k, val]) => (
              <tr key={k}>
                <td>{k}</td>
                <td>{val}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
      {open && <ActionDialog action={open} v={v} onClose={() => setOpen(null)} />}
    </>
  );
}
