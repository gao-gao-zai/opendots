// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → API 令牌（m5-spec 第 5 节、11.2）：令牌列表（名字、档位、状态、建立、领取、最后使用、到期），
// 新建（档位三选一、有效期）、建好后大字显示配对码和倒计时、"Claude Code / Codex / 其他程序"三个标签页的命令，
// 详情列最近的操作，吊销；页底是网页会话列表和第 5.12 节的表。
// 里程碑 6（m6-spec 4.9、10.2）：已领取的令牌的详情里也有接到 Claude Code、Codex 的两条命令（安装位置变了的通知链到这里）。
// 新建和详情在右边的抽屉里打开（#/settings/tokens/new、#/settings/tokens/<令牌编号>），和外部智能体一样浮在设置内容上面。
import { useCallback, useEffect, useState } from "react";
import type { ApiTokenScope, InstallChannel } from "@opendots/contracts";
import { useSystem } from "../../api/queries.ts";
import {
  useApiTokenActivity,
  useApiTokens,
  useCreateApiToken,
  usePairing,
  useRegeneratePairing,
  useRenameApiToken,
  useRevokeApiToken,
  useRevokeWebSession,
  useWebSessions,
} from "../../api/tokens.ts";
import type { ApiTokenView, WebSessionView } from "../../api/tokens.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { FilterTabs } from "../../components/Controls.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { Drawer, DrawerPanel, DrawerSection } from "../../components/Drawer.tsx";
import { FieldRow, FormRows, PickRow, SelectRow, TextRow } from "../../components/fields.tsx";
import { KeyValue, Section } from "../../components/Layout.tsx";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { Empty, ErrorBox, Loading, Time } from "../../components/ui.tsx";
import { tokenText } from "../../i18n/zh.ts";
import { copyText } from "../../lib/clipboard.ts";
import { links, navigate } from "../../lib/router.ts";
import {
  AUTH_HEADER,
  DEFAULT_EXPIRY,
  EXPIRY_CHOICES,
  SCOPES,
  STATE_DOT,
  claimCommands,
  clientCommands,
  commandTypeText,
  countdown,
  displayCode,
  expiresAtFor,
  msLeft,
  pairCommands,
  tokenNameIssue,
  tokenState,
} from "./tokens.ts";
import type { ExpiryChoice, ShellCommand, ShimPaths } from "./tokens.ts";

/** 抽屉里打开什么（路由的 itemId）：new 是新建，别的是令牌编号。 */
export function tokenDrawerItem(itemId: string | null): { kind: "new" } | { kind: "token"; id: string } | null {
  if (!itemId) return null;
  return itemId === "new" ? { kind: "new" } : { kind: "token", id: itemId };
}

/** 现在打开网页用的地址（给小程序的 --url）。 */
function pageOrigin(): string {
  return typeof window === "undefined" ? "http://127.0.0.1:7787" : window.location.origin;
}

/** 每秒走一次的时间（配对码的倒计时）。 */
function useNowEverySecond(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const h = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(h);
  }, [active]);
  return now;
}

/** 一段能复制的命令。 */
function CopyCommand({ text }: { text: string }) {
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
        {copied ? tokenText.copied : tokenText.copy}
      </Button>
    </div>
  );
}

type ClientTab = "claude" | "codex" | "other";

/** 一组命令：Windows 上 PowerShell、cmd 各一条，前面标上是哪个。 */
function ShellCommands({ cmds }: { cmds: readonly ShellCommand[] }) {
  return (
    <>
      {cmds.map((c) => (
        <div key={c.text}>
          {c.shell && <p className="set-note">{tokenText.shell[c.shell]}</p>}
          <CopyCommand text={c.text} />
        </div>
      ))}
    </>
  );
}

/** 三个标签页：Claude Code、Codex、其他程序（第 5.9 节）。路径用服务端给的（GET /api-tokens 的 mcpShim），复制就能运行。 */
export function ClientSetup({ tokenId, code, shim }: { tokenId: string; code: string; shim: ShimPaths }) {
  const [tab, setTab] = useState<ClientTab>("claude");
  const url = pageOrigin();
  const cmds = clientCommands(tokenId, shim);
  const pathsKnown = !!shim?.scriptPath;
  return (
    <div className="tok-setup">
      <FilterTabs<ClientTab>
        label={tokenText.pairingTitle}
        value={tab}
        onChange={setTab}
        tabs={(["claude", "codex", "other"] as const).map((v) => ({ value: v, label: tokenText.tabs[v] }))}
      />
      {tab === "other" ? (
        <div className="set-stack">
          <p className="set-note">{tokenText.otherIntro}</p>
          <p className="set-note">{tokenText.otherClaim}</p>
          <ShellCommands cmds={claimCommands(code, url, shim)} />
          <p className="set-note">{tokenText.otherUse}</p>
          <CopyCommand text={AUTH_HEADER} />
          <p className="set-note">{tokenText.otherMcp(url)}</p>
          <p className="set-note">{tokenText.otherAccept}</p>
          <p className="set-note">{tokenText.otherTicket(url)}</p>
          <div className="notice">{tokenText.otherWarn}</div>
        </div>
      ) : (
        <div className="set-stack">
          <p className="set-note">{pathsKnown ? tokenText.stepPair : tokenText.stepPairUnknown}</p>
          <ShellCommands cmds={pairCommands(code, url, shim)} />
          <p className="set-note">{tokenText.stepPairNote}</p>
          <p className="set-note">{tokenText.stepAdd(tokenText.tabs[tab])}</p>
          {cmds[tab].map((c) => (
            <CopyCommand key={c} text={c} />
          ))}
          <p className="set-note">{pathsKnown ? tokenText.pathsKnown : tokenText.pathsNote}</p>
        </div>
      )}
    </div>
  );
}

type ReconnectTab = "claude" | "codex";

export interface ReconnectViewProps {
  tokenId: string;
  shim: ShimPaths;
  /** GET /system 的 install.channel（老的后台没有为 null）：安装版另写一句升级以后不用重新加。 */
  channel: InstallChannel | null;
  tab: ReconnectTab;
  onTab: (tab: ReconnectTab) => void;
}

/**
 * 已领取的令牌：接到 Claude Code、Codex 的两条命令（先删掉旧的，再按这次的位置加），和配对时 ClientSetup 的第 2 步同一份
 * （clientCommands，和小程序 pair 打印的一字不差）。令牌文件在配置目录的 clients 下（<配置目录>/clients/<令牌编号>.json），
 * 不随安装位置变，所以不用重新领取。
 */
export function ReconnectView({ tokenId, shim, channel, tab, onTab }: ReconnectViewProps) {
  const cmds = clientCommands(tokenId, shim);
  const pathsKnown = !!shim?.scriptPath;
  return (
    <DrawerSection title={tokenText.reconnectTitle}>
      <div className="set-stack">
        <p className="set-note">{tokenText.reconnectIntro}</p>
        {channel === "installer" && <p className="set-note">{tokenText.reconnectInstaller}</p>}
        <div className="tok-setup">
          <FilterTabs<ReconnectTab>
            label={tokenText.reconnectTitle}
            value={tab}
            onChange={onTab}
            tabs={(["claude", "codex"] as const).map((v) => ({ value: v, label: tokenText.tabs[v] }))}
          />
          <div className="set-stack">
            {cmds[tab].map((c) => (
              <CopyCommand key={c} text={c} />
            ))}
            <p className="set-note">{pathsKnown ? tokenText.reconnectPathsKnown : tokenText.reconnectPathsNote}</p>
          </div>
        </div>
      </div>
    </DrawerSection>
  );
}

function ReconnectBlock({ token }: { token: ApiTokenView }) {
  const [tab, setTab] = useState<ReconnectTab>("claude");
  const shim = useApiTokens().data?.mcpShim ?? null;
  const channel = useSystem().data?.install?.channel ?? null;
  return <ReconnectView tokenId={token.id} shim={shim} channel={channel} tab={tab} onTab={setTab} />;
}

/** 等待领取的令牌：配对码大字、倒计时、命令；没有能用的配对码时给"重新生成配对码"。 */
function PairingBlock({ token }: { token: ApiTokenView }) {
  const pairing = usePairing(token.id);
  const regen = useRegeneratePairing();
  const shim = useApiTokens().data?.mcpShim ?? null;
  const live = !!pairing && msLeft(pairing.expiresAt, Date.now()) > 0;
  const now = useNowEverySecond(live);
  const left = pairing ? msLeft(pairing.expiresAt, now) : 0;
  const button = (
    <Button variant={pairing ? "outline" : "primary"} disabled={regen.isPending} onClick={() => regen.mutate(token.id)} title={tokenText.regenerateHint}>
      {tokenText.regenerate}
    </Button>
  );
  return (
    <DrawerSection title={tokenText.pairingTitle}>
      {pairing && left > 0 ? (
        <div className="set-stack">
          <div className="tok-code" aria-live="polite">
            <span className="tok-code-text">{displayCode(pairing.code)}</span>
            <span className="tok-code-left">{tokenText.pairingLeft(countdown(left))}</span>
          </div>
          <p className="set-note">{tokenText.pairingHint}</p>
          <ClientSetup tokenId={token.id} code={pairing.code} shim={shim} />
          <div className="actions-row">{button}</div>
        </div>
      ) : (
        <div className="set-stack">
          <p className="set-note">{pairing ? tokenText.pairingExpired : tokenText.pairingNone}</p>
          <div className="actions-row">{button}</div>
        </div>
      )}
      <ErrorBox error={regen.error} />
    </DrawerSection>
  );
}

/** 吊销按钮和确认框。 */
function RevokeButton({ token, size }: { token: ApiTokenView; size?: "sm" }) {
  const revoke = useRevokeApiToken();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size={size} onClick={() => setOpen(true)}>
        {tokenText.revoke}
      </Button>
      <ConfirmDialog
        open={open}
        title={tokenText.revokeTitle(token.name)}
        confirmLabel={tokenText.revoke}
        pending={revoke.isPending}
        error={revoke.error}
        onConfirm={() => revoke.mutate(token.id, { onSuccess: () => setOpen(false) })}
        onCancel={() => setOpen(false)}
      >
        {tokenText.revokeBody}
      </ConfirmDialog>
    </>
  );
}

function scopeText(scope: ApiTokenScope): string {
  return tokenText.scopes[scope][0];
}

/** 列表里的一行。 */
function TokenRow({ token }: { token: ApiTokenView }) {
  const state = tokenState(token);
  const facts = [
    [tokenText.createdAt, token.createdAt],
    [tokenText.claimedAt, token.claimedAt],
    [tokenText.lastUsedAt, token.lastUsedAt],
  ] as const;
  return (
    <div className={`set-row set-item${state === "revoked" ? " tok-revoked" : ""}`}>
      <div className="lab">
        <div className="h">
          <a className="set-plain-link" href={links.settings("tokens", token.id)}>
            {token.name}
          </a>
          <span className="set-sep">·</span>
          <span className="tok-scope">{scopeText(token.scope)}</span>
        </div>
        <div className="d">
          {facts.map(([k, v], i) => (
            <span key={k} className="set-nowrap">
              {i > 0 && <span className="set-sep">·</span>}
              {k} <Time iso={v} />
            </span>
          ))}
          <span className="set-nowrap">
            <span className="set-sep">·</span>
            {tokenText.expiresAt} {token.expiresAt ? <Time iso={token.expiresAt} /> : tokenText.never}
          </span>
        </div>
      </div>
      <div className="set-row-meta">
        <StatusDot kind={STATE_DOT[state]} label={tokenText.state[state]} />
      </div>
      <div className="actions-row">
        <ButtonLink size="sm" href={links.settings("tokens", token.id)}>
          {tokenText.details}
        </ButtonLink>
        {state !== "revoked" && <RevokeButton token={token} size="sm" />}
      </div>
    </div>
  );
}

/** 网页会话列表（第 5.11 节）：这个浏览器标出来；吊销。 */
function WebSessions() {
  const sessions = useWebSessions();
  const revoke = useRevokeWebSession();
  const [target, setTarget] = useState<WebSessionView | null>(null);
  const items = sessions.data?.items ?? [];
  return (
    <Section title={tokenText.webTitle} desc={tokenText.webDesc} count={sessions.isPending ? null : items.length}>
      <ErrorBox error={sessions.error} />
      {sessions.isPending ? (
        <Loading />
      ) : items.length === 0 ? (
        <FormRows>
          <Empty>{tokenText.webEmpty}</Empty>
        </FormRows>
      ) : (
        <FormRows>
          {items.map((s, i) => (
            <div className="set-row set-item" key={s.id}>
              <div className="lab">
                <div className="h">
                  {tokenText.webName(i + 1)}
                  {s.current && <Tag>{tokenText.webCurrent}</Tag>}
                </div>
                <div className="d">
                  <span className="set-nowrap">
                    {tokenText.createdAt} <Time iso={s.createdAt} />
                  </span>
                  <span className="set-sep">·</span>
                  <span className="set-nowrap">
                    {tokenText.lastUsedAt} <Time iso={s.lastSeenAt} />
                  </span>
                  <span className="set-sep">·</span>
                  <span className="set-nowrap">
                    {tokenText.webExpires} <Time iso={s.expiresAt} />
                  </span>
                </div>
              </div>
              <div className="actions-row">
                <Button size="sm" onClick={() => setTarget(s)}>
                  {tokenText.revoke}
                </Button>
              </div>
            </div>
          ))}
        </FormRows>
      )}
      <ConfirmDialog
        open={target !== null}
        title={tokenText.webRevokeTitle(!!target?.current)}
        confirmLabel={tokenText.revoke}
        pending={revoke.isPending}
        error={revoke.error}
        onConfirm={() => target && revoke.mutate(target.id, { onSuccess: () => setTarget(null) })}
        onCancel={() => setTarget(null)}
      >
        {tokenText.webRevokeBody(!!target?.current)}
      </ConfirmDialog>
    </Section>
  );
}

/** 第 5.12 节的表，加第 5.10 节"尽力而为"的说明。 */
function HonestTable() {
  return (
    <Section title={tokenText.honestTitle}>
      <table className="grid tok-honest">
        <thead>
          <tr>
            <th>{tokenText.honestRule}</th>
            <th>{tokenText.honestStrength}</th>
          </tr>
        </thead>
        <tbody>
          {tokenText.honestRows.map(([rule, strength]) => (
            <tr key={rule}>
              <td>{rule}</td>
              <td>{strength}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="set-note">{tokenText.selfAgentsNote}</p>
    </Section>
  );
}

export function TokensSettings() {
  const tokens = useApiTokens();
  const items = tokens.data?.items ?? [];
  return (
    <>
      <Section title={tokenText.section} desc={tokenText.sectionDesc} count={tokens.isPending ? null : items.length}>
        <div className="set-stack">
          <ErrorBox error={tokens.error} />
          {tokens.isPending ? (
            <Loading />
          ) : items.length === 0 ? (
            <FormRows>
              <Empty>{tokenText.empty}</Empty>
            </FormRows>
          ) : (
            <FormRows>
              {items.map((tk) => (
                <TokenRow key={tk.id} token={tk} />
              ))}
            </FormRows>
          )}
          <div className="actions-row">
            <ButtonLink href={links.settings("tokens", "new")} icon="plus">
              {tokenText.create}
            </ButtonLink>
          </div>
        </div>
      </Section>
      <WebSessions />
      <HonestTable />
    </>
  );
}

/** 新建：名字、档位三选一、有效期。被接受后打开这个令牌的详情（配对码在那里）。 */
export function CreateTokenForm() {
  const tokens = useApiTokens();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<ApiTokenScope>("operate");
  const [expiry, setExpiry] = useState<ExpiryChoice>(DEFAULT_EXPIRY);
  const [touched, setTouched] = useState(false);
  const create = useCreateApiToken((id) => navigate(links.settings("tokens", id)));
  const issue = tokenNameIssue(name, tokens.data?.items ?? []);
  return (
    <form
      className="form set-stack"
      onSubmit={(e) => {
        e.preventDefault();
        setTouched(true);
        if (issue || create.isPending) return;
        create.mutate({ name: name.trim(), scope, expiresAt: expiresAtFor(expiry, Date.now()) });
      }}
    >
      <FormRows>
        <TextRow
          label={tokenText.name}
          hint={tokenText.nameHint}
          value={name}
          onChange={setName}
          placeholder={tokenText.namePlaceholder}
          maxLength={60}
          wide
          error={touched && issue ? issue : undefined}
        />
      </FormRows>
      <FieldRow label={tokenText.scope} stacked>
        <FormRows>
          {SCOPES.map((s) => {
            const [title, can] = tokenText.scopes[s];
            return (
              <PickRow
                key={s}
                type="radio"
                name="token-scope"
                label={title}
                hint={`${can}${tokenText.approvalsWebOnly}${s === "admin" ? tokenText.adminLimit : ""}`}
                checked={scope === s}
                onChange={() => setScope(s)}
              />
            );
          })}
        </FormRows>
      </FieldRow>
      <FormRows>
        <SelectRow<ExpiryChoice>
          label={tokenText.expiry}
          value={expiry}
          onChange={setExpiry}
          options={EXPIRY_CHOICES.map((c) => ({ value: c, label: tokenText.expiryChoices[c] }))}
        />
      </FormRows>
      <ErrorBox error={create.error} />
      <div className="actions-row">
        <Button type="submit" variant="primary" disabled={create.isPending}>
          {tokenText.submit}
        </Button>
      </div>
    </form>
  );
}

/** 详情里的名字一行：没吊销的能改名（api_token.update，审查 F-TK-2）。 */
function TokenNameRow({ token, all }: { token: ApiTokenView; all: readonly ApiTokenView[] }) {
  const rename = useRenameApiToken();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(token.name);
  if (!editing)
    return (
      <span className="tok-name-row">
        <span>{token.name}</span>
        {token.status !== "revoked" && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setName(token.name);
              rename.reset();
              setEditing(true);
            }}
          >
            {tokenText.rename}
          </Button>
        )}
      </span>
    );
  const others = all.filter((t) => t.id !== token.id);
  const issue = name.trim() === token.name ? null : tokenNameIssue(name, others);
  return (
    <form
      className="tok-rename"
      onSubmit={(e) => {
        e.preventDefault();
        const n = name.trim();
        if (issue) return;
        if (n === token.name) return setEditing(false);
        rename.mutate({ tokenId: token.id, name: n }, { onSuccess: () => setEditing(false) });
      }}
    >
      {/* 抽屉里窄：不用整行的 TextRow（标签、说明、输入框三栏会撑出横向滚动条），这一行本来就叫"名字" */}
      <input
        className="input"
        aria-label={tokenText.name}
        aria-invalid={issue ? true : undefined}
        value={name}
        maxLength={60}
        autoComplete="off"
        spellCheck={false}
        autoFocus
        onChange={(e) => setName(e.target.value)}
      />
      <small className={issue ? "set-err-text" : "muted"}>{issue ?? tokenText.renameHint}</small>
      <ErrorBox error={rename.error} />
      <div className="actions-row">
        <Button type="submit" size="sm" variant="primary" disabled={rename.isPending || !!issue}>
          {tokenText.renameSave}
        </Button>
        <Button size="sm" viewOnly onClick={() => setEditing(false)}>
          取消
        </Button>
      </div>
    </form>
  );
}

/** 详情：名字（能改）、档位、状态、几个时间；过期、吊销的写下一步；等待领取的给配对码；已领取的给接到 Claude Code、Codex 的命令；最近的操作；吊销。 */
export function TokenDetail({ tokenId }: { tokenId: string }) {
  const tokens = useApiTokens();
  const activity = useApiTokenActivity(tokenId);
  if (tokens.isPending) return <Loading />;
  if (tokens.error) return <ErrorBox error={tokens.error} />;
  const token = tokens.data.items.find((t) => t.id === tokenId);
  if (!token) return <Empty>{tokenText.notFound}</Empty>;
  const state = tokenState(token);
  const acts = activity.data?.items ?? [];
  return (
    <>
      <DrawerSection>
        <KeyValue
          items={[
            [tokenText.name, <TokenNameRow key="n" token={token} all={tokens.data.items} />],
            [tokenText.scope, scopeText(token.scope)],
            ["状态", <StatusDot key="s" kind={STATE_DOT[state]} label={tokenText.state[state]} />],
            [tokenText.createdAt, <Time key="c" iso={token.createdAt} />],
            [tokenText.claimedAt, <Time key="l" iso={token.claimedAt} />],
            [tokenText.lastUsedAt, <Time key="u" iso={token.lastUsedAt} />],
            [tokenText.expiresAt, token.expiresAt ? <Time key="e" iso={token.expiresAt} /> : tokenText.never],
            token.revokedAt ? [tokenText.revokedAt, <Time key="r" iso={token.revokedAt} />] : null,
          ]}
        />
      </DrawerSection>
      {(state === "expired" || state === "revoked") && (
        <DrawerSection>
          <p className="notice">{tokenText.nextStep[state]}</p>
          <div className="actions-row">
            <ButtonLink size="sm" href={links.settings("tokens", "new")}>
              {tokenText.create}
            </ButtonLink>
          </div>
        </DrawerSection>
      )}
      {state === "pending" && <PairingBlock token={token} />}
      {state === "active" && <ReconnectBlock token={token} />}
      <DrawerSection title={tokenText.activityTitle} count={activity.isPending ? null : acts.length}>
        <ErrorBox error={activity.error} />
        {activity.isPending ? (
          <Loading />
        ) : acts.length === 0 ? (
          <Empty>{tokenText.activityEmpty}</Empty>
        ) : (
          <ul className="tok-acts">
            {acts.map((a) => (
              <li key={a.commandId}>
                <span className="tok-act-what" title={a.commandType}>
                  {commandTypeText(a.commandType)}
                </span>
                {a.status === "rejected" && <Tag tone="danger">{tokenText.activityRejected}</Tag>}
                <Time iso={a.at} />
                {a.error?.message && <div className="tok-act-err">{a.error.message}</div>}
              </li>
            ))}
          </ul>
        )}
      </DrawerSection>
      {state !== "revoked" && (
        <DrawerSection>
          <div className="actions-row">
            <RevokeButton token={token} />
          </div>
        </DrawerSection>
      )}
    </>
  );
}

/** 右边的抽屉：新建、详情，浮在设置内容上面（.rt-drawer-float）。关上回到 #/settings/tokens。 */
export function TokenDrawer({ itemId }: { itemId: string | null }) {
  const item = tokenDrawerItem(itemId);
  // 抽屉标题写令牌的名字，有好几个令牌时认得出是哪个（审查 F-TK-2）
  const tokens = useApiTokens();
  const name = item?.kind === "token" ? (tokens.data?.items.find((t) => t.id === item.id)?.name ?? null) : null;
  const close = useCallback(() => navigate(links.settings("tokens")), []);
  return (
    <div className="rt-drawer-float">
      <Drawer open={item !== null} onClose={close} label={tokenText.section}>
        {item?.kind === "new" && (
          <DrawerPanel kicker={tokenText.section} title={tokenText.createTitle}>
            <CreateTokenForm />
          </DrawerPanel>
        )}
        {item?.kind === "token" && (
          <DrawerPanel kicker={name ? tokenText.detailTitle : tokenText.section} title={name ?? tokenText.detailTitle}>
            <TokenDetail tokenId={item.id} />
          </DrawerPanel>
        )}
      </Drawer>
    </div>
  );
}
