// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 系统和 Codex：版本、登录、可选模型、自检结果、Windows 沙箱是否就绪和初始化入口（GET /system）。
import type { SystemStatus } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useSystem } from "../../api/queries.ts";
import { ErrorBox, JsonFold, Loading, StatusBadge } from "../../components/ui.tsx";
import { label, windowsSandboxMode } from "../../i18n/zh.ts";

type Sandbox = NonNullable<SystemStatus["codex"]["windowsSandbox"]>;

function asSandbox(v: unknown): Sandbox | null {
  const s = v as Partial<Sandbox> | null;
  return s && typeof s === "object" && typeof s.mode === "string" ? (s as Sandbox) : null;
}

function Ok({ ok, yes, no }: { ok: boolean | null; yes: string; no: string }) {
  if (ok === null) return <StatusBadge status="pending" text="未知" />;
  return <StatusBadge status={ok ? "ready" : "failed"} text={ok ? yes : no} />;
}

function WindowsSandbox({ raw, isWindows }: { raw: unknown; isWindows: boolean }) {
  const setup = useCommand(() => commands.windowsSandboxSetup(), { invalidate: () => [qk.system()] });
  const sb = asSandbox(raw);
  if (!isWindows && !sb) return <span className="muted">不是 Windows，不需要</span>;
  return (
    <div style={{ display: "grid", gap: 6 }}>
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
        <button type="button" disabled={setup.isPending || !!sb?.setupInProgress} onClick={() => setup.mutate()}>
          {sb?.setupInProgress ? "正在初始化…" : "初始化 Windows 沙箱"}
        </button>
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
    <div className="form" style={{ maxWidth: 820 }}>
      <fieldset>
        <legend>Codex</legend>
        <dl className="kv">
          <dt>版本</dt>
          <dd>{s.codex.version ?? <span className="muted">没找到 codex</span>}</dd>
          <dt>登录</dt>
          <dd><Ok ok={s.codex.loggedIn} yes="已登录" no="没登录，请在终端里运行 codex login" /></dd>
          <dt>可选模型</dt>
          <dd>
            {(s.codex.models ?? []).length > 0 ? (s.codex.models ?? []).join("、") : <span className="muted">还没有读到模型列表</span>}
          </dd>
          {s.codex.message && (
            <>
              <dt>提示</dt>
              <dd>{s.codex.message}</dd>
            </>
          )}
          <dt>Windows 沙箱</dt>
          <dd><WindowsSandbox raw={s.codex.windowsSandbox} isWindows={s.platform === "win32"} /></dd>
        </dl>
      </fieldset>
      <fieldset>
        <legend>OpenDots</legend>
        <dl className="kv">
          <dt>版本</dt>
          <dd>{s.version}</dd>
          <dt>数据目录</dt>
          <dd><code>{s.dataDir}</code></dd>
          <dt>平台</dt>
          <dd>{s.platform}</dd>
          <dt>Agent</dt>
          <dd>{s.runningAgents} 个在运行，上限 {s.maxConcurrentAgents}</dd>
        </dl>
      </fieldset>
      <fieldset>
        <legend>自检</legend>
        <dl className="kv">
          <dt>Node</dt>
          <dd><Ok ok={s.checks.node.ok} yes={s.checks.node.version} no={`${s.checks.node.version}（版本太低）`} /></dd>
          <dt>SQLite</dt>
          <dd>
            {s.checks.sqlite.version ?? "—"} · FTS5 <Ok ok={s.checks.sqlite.fts5} yes="可用" no="不可用" /> · trigram 分词{" "}
            <Ok ok={s.checks.sqlite.trigram} yes="可用" no="不可用" />
          </dd>
          <dt>git</dt>
          <dd><Ok ok={s.checks.git.ok} yes={s.checks.git.version ?? "可用"} no={s.checks.git.version ?? "没找到"} /></dd>
        </dl>
      </fieldset>
    </div>
  );
}
