// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 系统和 Codex：版本、登录、可选模型、自检结果、Windows 沙箱是否就绪和初始化入口（GET /system）。
import type { ReactNode } from "react";
import type { SystemStatus } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useSystem } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { FormRows } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, JsonFold, Loading } from "../../components/ui.tsx";
import { label, windowsSandboxMode } from "../../i18n/zh.ts";

/** 只读的一行：左边名字，右边值（左对齐，能换行）。 */
function InfoRow({ k, children }: { k: ReactNode; children: ReactNode }) {
  return (
    <div className="set-row set-kv">
      <div className="k">{k}</div>
      <div className="v">{children}</div>
    </div>
  );
}

type Sandbox = NonNullable<SystemStatus["codex"]["windowsSandbox"]>;

function asSandbox(v: unknown): Sandbox | null {
  const s = v as Partial<Sandbox> | null;
  return s && typeof s === "object" && typeof s.mode === "string" ? (s as Sandbox) : null;
}

function Ok({ ok, yes, no }: { ok: boolean | null; yes: string; no: string }) {
  if (ok === null) return <StatusDot status="pending" label="未知" />;
  return <StatusDot status={ok ? "ready" : "failed"} label={ok ? yes : no} />;
}

function WindowsSandbox({ raw, isWindows }: { raw: unknown; isWindows: boolean }) {
  const setup = useCommand(() => commands.windowsSandboxSetup(), { invalidate: () => [qk.system()] });
  const sb = asSandbox(raw);
  if (!isWindows && !sb) return <span className="muted">不是 Windows，不需要</span>;
  return (
    <div className="set-stack">
      {sb ? (
        <dl className="kv">
          <dt>模式</dt>
          <dd>{label(windowsSandboxMode, sb.mode)}{sb.effective ? `（实际用 ${sb.effective}）` : ""}</dd>
          <dt>就绪</dt>
          <dd>{sb.readiness ?? "—"}</dd>
          <dt>自检</dt>
          <dd><Ok ok={sb.probeOk} yes="通过" no="没通过" /> {sb.probeMessage && <span className="muted">{sb.probeMessage}</span>}</dd>
        </dl>
      ) : raw !== null && raw !== undefined ? (
        <JsonFold value={raw} summary="沙箱状态" />
      ) : (
        <span className="muted">还没有读到沙箱状态</span>
      )}
      <div className="actions-row">
        <Button size="sm" disabled={setup.isPending || !!sb?.setupInProgress} onClick={() => setup.mutate()}>
          {sb?.setupInProgress ? "正在初始化…" : "初始化 Windows 沙箱"}
        </Button>
        <span className="muted small">只对 elevated 模式有用，可能会弹出管理员授权。</span>
      </div>
      <ErrorBox error={setup.error} />
    </div>
  );
}

export function CodexStatus() {
  const system = useSystem();
  if (system.isPending) return <Loading />;
  if (system.error) return <ErrorBox error={system.error} />;
  const s = system.data;
  return (
    <>
      <Section title="Codex">
        <FormRows>
          <InfoRow k="版本">{s.codex.version ?? <span className="muted">没找到 codex</span>}</InfoRow>
          <InfoRow k="登录">
            <Ok ok={s.codex.loggedIn} yes="已登录" no="没登录，请在终端里运行 codex login" />
          </InfoRow>
          <InfoRow k="可选模型">
            {(s.codex.models ?? []).length > 0 ? (s.codex.models ?? []).join("、") : <span className="muted">还没有读到模型列表</span>}
          </InfoRow>
          {s.codex.message && <InfoRow k="提示">{s.codex.message}</InfoRow>}
          <InfoRow k="Windows 沙箱">
            <WindowsSandbox raw={s.codex.windowsSandbox} isWindows={s.platform === "win32"} />
          </InfoRow>
        </FormRows>
      </Section>
      <Section title="OpenDots">
        <FormRows>
          <InfoRow k="版本">{s.version}</InfoRow>
          <InfoRow k="数据目录">
            <code>{s.dataDir}</code>
          </InfoRow>
          <InfoRow k="平台">{s.platform}</InfoRow>
          <InfoRow k="Agent">
            {s.runningAgents} 个在运行，上限 {s.maxConcurrentAgents}
          </InfoRow>
        </FormRows>
      </Section>
      <Section title="自检">
        <FormRows>
          <InfoRow k="Node">
            <Ok ok={s.checks.node.ok} yes={s.checks.node.version} no={`${s.checks.node.version}（版本太低）`} />
          </InfoRow>
          <InfoRow k="SQLite">
            <span className="set-inline">
              {s.checks.sqlite.version ?? "—"}
              <span className="set-sep">·</span>FTS5 <Ok ok={s.checks.sqlite.fts5} yes="可用" no="不可用" />
              <span className="set-sep">·</span>trigram 分词 <Ok ok={s.checks.sqlite.trigram} yes="可用" no="不可用" />
            </span>
          </InfoRow>
          <InfoRow k="git">
            <Ok ok={s.checks.git.ok} yes={s.checks.git.version ?? "可用"} no={s.checks.git.version ?? "没找到"} />
          </InfoRow>
        </FormRows>
      </Section>
    </>
  );
}
