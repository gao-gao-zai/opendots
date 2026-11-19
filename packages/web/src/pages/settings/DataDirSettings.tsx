// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 数据目录（m5-spec 第 10 节、11.2）：路径、来源、主密钥的位置、各部分的大小；"搬到别的位置"对话框：
// 填路径 → 检查结果（问题和警告逐条列出，警告要逐条勾选）→ 正在跑的 Agent 和 Dot → 开始 → 进度条（每秒查 GET /data-dir）
// → 搬完服务用新位置重启，网页自动重连（关口变成 maintenance 后整页换成维护中页，gate/MaintenancePage.tsx，也用这里的进度条）；
// 上次搬家的结果；旧目录的列表和"删除"按钮。纯逻辑和文字在 dataDir.ts。
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useCancelRelocation, useCheckTarget, useDataDir, useDeletePrevious, useRelocate } from "../../api/dataDir.ts";
import type { ActiveRelocation, DataDirCheckResult, DataDirView, DeletePreviousResult } from "../../api/dataDir.ts";
import { useSystem } from "../../api/queries.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { CheckField, FieldRow, FormRows, TextField } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox, Loading, Time } from "../../components/ui.tsx";
import { formatBytes } from "../../lib/format.ts";
import { InfoRow } from "./SystemInfoSection.tsx";
import {
  canCancel,
  canProceed,
  copyNoteText,
  dataDirText,
  lastRelocationText,
  partLabel,
  progressPercent,
  progressText,
  runningText,
  sourceText,
  spaceText,
} from "./dataDir.ts";
import type { RelocateStep } from "./dataDir.ts";

/** 搬家的进度：从哪到哪、进度条、阶段、取消（只在停下、复制、核对时）。维护中页也用它。 */
export function RelocationProgress({ r }: { r: ActiveRelocation }) {
  const cancel = useCancelRelocation();
  const pct = progressPercent(r);
  return (
    <div className="move-progress">
      <div className="move-route">
        <code>{r.from}</code>
        <span aria-hidden="true">→</span>
        <code>{r.to}</code>
      </div>
      {pct !== null && (
        <div className="progress-line">
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
            <span style={{ width: `${pct}%` }} />
          </div>
          <span className="val">{pct}%</span>
        </div>
      )}
      <p className="move-phase">{progressText(r)}</p>
      {r.error && <p className="notice danger">{r.error}</p>}
      {canCancel(r.phase) && (
        <div>
          <Button size="sm" disabled={cancel.isPending || cancel.isSuccess} onClick={() => cancel.mutate()}>
            {cancel.isSuccess ? "正在取消……" : "取消搬家"}
          </Button>
        </div>
      )}
      <ErrorBox error={cancel.error} />
      <p className="small muted">搬完会在同一个端口用新位置重启，这个页面会自动重连；不用关掉它。</p>
    </div>
  );
}

/** 多步的对话框（浏览器自带的 <dialog>，Esc 等于取消）：按钮由每一步自己给。 */
function StepDialog({ title, onCancel, actions, children }: { title: ReactNode; onCancel: () => void; actions: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog dialog-wide"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <h2>{title}</h2>
      <div className="dialog-body">{children}</div>
      <div className="dialog-actions">{actions}</div>
    </dialog>
  );
}

/** 检查结果：问题（不能搬）、警告（逐条勾选）、空间。 */
export function CheckResultView({ result, accepted, onToggle }: { result: DataDirCheckResult; accepted: ReadonlySet<string>; onToggle: (code: string, on: boolean) => void }) {
  return (
    <div className="move-check">
      <div className="move-route">
        <span className="muted">目标</span>
        <code>{result.target}</code>
      </div>
      {result.problems.length > 0 && (
        <>
          <p>不能搬到这里：</p>
          <ul className="move-problems">
            {result.problems.map((p, i) => (
              <li key={`${p.code}-${i}`}>{p.message}</li>
            ))}
          </ul>
          <p className="small muted">改一下路径再检查。</p>
        </>
      )}
      {result.problems.length === 0 && result.warnings.length === 0 && <p>检查通过，没有问题。</p>}
      {result.warnings.length > 0 && (
        <>
          <p>{result.problems.length > 0 ? "另外还有这些要注意：" : "能搬，但这些要你逐条确认："}</p>
          <div className="move-warnings">
            {result.warnings.map((w) => (
              <CheckField key={w.code} label={w.message} checked={accepted.has(w.code)} onChange={(on) => onToggle(w.code, on)} />
            ))}
          </div>
        </>
      )}
      <p className="small muted">
        {spaceText(result)}（数据目录 {formatBytes(result.sizes.total)} × 1.1，再留 512 MB）
      </p>
    </div>
  );
}

/** "搬到别的位置"对话框。 */
export function RelocateDialog({ view, onClose, initial }: { view: DataDirView; onClose: () => void; initial?: { step: RelocateStep; target: string; result: DataDirCheckResult | null } }) {
  const [step, setStep] = useState<RelocateStep>(initial?.step ?? "target");
  const [target, setTarget] = useState(initial?.target ?? "");
  const [result, setResult] = useState<DataDirCheckResult | null>(initial?.result ?? null);
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  const check = useCheckTarget();
  const relocate = useRelocate();
  const progress = useDataDir({ poll: relocate.isSuccess });
  const active = progress.data?.relocation?.active ? progress.data.relocation : null;
  // 进入确认那一步时重拉一次 GET /data-dir（审查 F-13）：不搬家时它不轮询，设置页开久了正在跑的个数可能是旧的
  const { refetch } = progress;
  useEffect(() => {
    if (step === "confirm") void refetch();
  }, [step, refetch]);
  const running = progress.data?.running ?? view.running;
  const runCheck = () =>
    check.mutate(target.trim(), {
      onSuccess: (r) => {
        setResult(r);
        setAccepted(new Set());
        setStep("check");
      },
    });
  const toggle = (code: string, on: boolean) => {
    const next = new Set(accepted);
    if (on) next.add(code);
    else next.delete(code);
    setAccepted(next);
  };
  const cancelBtn = (
    <Button onClick={onClose} autoFocus>
      取消
    </Button>
  );
  if (relocate.isSuccess || relocate.isPending) {
    return (
      <StepDialog title="正在搬" onCancel={() => {}} actions={null}>
        {active ? <RelocationProgress r={active} /> : <Loading what="正在开始……" />}
      </StepDialog>
    );
  }
  if (step === "target") {
    return (
      <StepDialog
        title={dataDirText.move}
        onCancel={onClose}
        actions={
          <>
            {cancelBtn}
            <Button variant="primary" disabled={!target.trim() || check.isPending} onClick={runCheck}>
              {check.isPending ? "正在检查……" : "检查"}
            </Button>
          </>
        }
      >
        <p>
          现在的数据目录是 <code>{view.path}</code>，{formatBytes(view.sizes.total)}。
        </p>
        <TextField
          label="新位置（绝对路径）"
          hint="不存在的目录，或者空目录；上级目录要存在、能写。不能在网络盘上，也不能在项目目录、工作区里。"
          placeholder="/data/opendots"
          value={target}
          onChange={setTarget}
        />
        <ErrorBox error={check.error} />
      </StepDialog>
    );
  }
  if (step === "check" && result) {
    return (
      <StepDialog
        title={dataDirText.move}
        onCancel={onClose}
        actions={
          <>
            {cancelBtn}
            <Button onClick={() => setStep("target")}>改路径</Button>
            <Button variant="primary" disabled={!canProceed(result, accepted)} onClick={() => setStep("confirm")}>
              下一步
            </Button>
          </>
        }
      >
        <CheckResultView result={result} accepted={accepted} onToggle={toggle} />
      </StepDialog>
    );
  }
  return (
    <StepDialog
      title={dataDirText.move}
      onCancel={onClose}
      actions={
        <>
          {cancelBtn}
          <Button onClick={() => setStep("check")}>上一步</Button>
          <Button variant="primary" disabled={!result} onClick={() => result && relocate.mutate({ target: result.target, acceptWarnings: [...accepted] })}>
            开始搬
          </Button>
        </>
      }
    >
      <div className="move-route">
        <code>{view.path}</code>
        <span aria-hidden="true">→</span>
        <code>{result?.target}</code>
      </div>
      <p>{runningText(running)}</p>
      <p>{dataDirText.restartNote}</p>
      <p>{copyNoteText(view.path)}</p>
      {view.source === "env" && <p className="notice">{sourceText("env").note}</p>}
      <ErrorBox error={relocate.error} />
    </StepDialog>
  );
}

/** 删旧目录的结果：删不完的列出来（可以再点一次），一起删掉的旧主密钥。 */
function DeleteOutcome({ r }: { r: DeletePreviousResult }) {
  if (r.failures.length > 0) {
    return (
      <div className="notice danger">
        有 {r.failures.length} 个没删掉（可能被别的程序占用），可以再点一次“删除”：
        <ul className="move-problems">
          {r.failures.map((f) => (
            <li key={f}>
              <code>{f}</code>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  return <p className="notice info">删掉了{r.masterKeyDeleted ? `，也删了旧的主密钥文件 ${r.masterKeyDeleted}` : ""}。</p>;
}

function PreviousDirs({ view }: { view: DataDirView }) {
  const del = useDeletePrevious();
  const [pending, setPending] = useState<{ moveId: string; path: string } | null>(null);
  const [outcome, setOutcome] = useState<DeletePreviousResult | null>(null);
  if (view.previous.length === 0 && !outcome) return null;
  return (
    <Section title="旧目录" count={view.previous.length} desc={dataDirText.previousNote}>
      {view.previous.length > 0 && (
        <FormRows>
          {view.previous.map((p) => (
            <FieldRow
              key={p.moveId}
              label={<code>{p.path}</code>}
              hint={
                <>
                  搬走于 <Time iso={p.movedAt} />
                  {" · "}
                  {p.exists ? formatBytes(p.bytes) : "已经不在了"}
                </>
              }
            >
              <div className="set-row-actions">
                <Button
                  size="sm"
                  onClick={() => {
                    del.reset();
                    setOutcome(null);
                    setPending({ moveId: p.moveId, path: p.path });
                  }}
                >
                  删除
                </Button>
              </div>
            </FieldRow>
          ))}
        </FormRows>
      )}
      {outcome && <DeleteOutcome r={outcome} />}
      <ConfirmDialog
        open={!!pending}
        title="删掉旧目录？"
        confirmLabel="删除"
        pending={del.isPending}
        error={del.error}
        onCancel={() => setPending(null)}
        onConfirm={() =>
          pending &&
          del.mutate(pending.moveId, {
            onSuccess: (r) => {
              setOutcome(r);
              setPending(null);
            },
          })
        }
      >
        <p>
          <code>{pending?.path}</code>
        </p>
        <p>{dataDirText.deleteBody}</p>
      </ConfirmDialog>
    </Section>
  );
}

/** "搬到别的位置"能不能点：没接上搬家、关口没开、正在搬时不能。 */
export function moveBlocked(view: DataDirView, gate: string | undefined): string | null {
  if (!view.relocationEnabled) return "这个服务没有开数据目录搬家";
  if (view.relocation?.active) return "正在搬";
  if (gate && gate !== "open") return "现在不能搬：先解锁或者等启动完";
  return null;
}

export function DataDirSettings() {
  const dd = useDataDir();
  const system = useSystem();
  const [moving, setMoving] = useState(false);
  if (dd.isPending) return <Loading />;
  if (dd.error) return <ErrorBox error={dd.error} />;
  const v = dd.data;
  const src = sourceText(v.source);
  const blocked = moveBlocked(v, system.data?.gate);
  const last = v.relocation && !v.relocation.active ? v.relocation : null;
  return (
    <>
      <p className="set-note set-lead">{dataDirText.lead}</p>
      <Section title="现在">
        <FormRows>
          <InfoRow k="路径">
            <code>{v.path}</code>
          </InfoRow>
          <InfoRow k="来源">
            <div>{src.label}</div>
            {src.note && <div className="muted small">{src.note}</div>}
          </InfoRow>
          <InfoRow k="主密钥文件">
            <code>{v.masterKeyFile}</code>
          </InfoRow>
          <InfoRow k="大小">
            {formatBytes(v.sizes.total)}，{v.sizes.files.toLocaleString("zh-CN")} 个文件
          </InfoRow>
        </FormRows>
        {v.sizes.parts.length > 0 && (
          <table className="grid move-parts">
            <thead>
              <tr>
                <th>部分</th>
                <th>大小</th>
              </tr>
            </thead>
            <tbody>
              {v.sizes.parts.map((p) => (
                <tr key={p.name}>
                  <td>
                    {partLabel(p.name)}
                    {partLabel(p.name) !== p.name && <code className="muted">{p.name}</code>}
                  </td>
                  <td className="num-tab">{formatBytes(p.bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="set-note">大小按需算，一分钟内不重算。</p>
      </Section>
      <Section title="搬家">
        <FormRows>
          <FieldRow label={dataDirText.move} hint={blocked ?? "搬到本机的另一个位置：先检查，再确认，一律复制、核对通过才切换。"}>
            <div className="set-row-actions">
              <Button size="sm" disabled={!!blocked} onClick={() => setMoving(true)}>
                {dataDirText.move}
              </Button>
            </div>
          </FieldRow>
        </FormRows>
        {v.relocation?.active && <RelocationProgress r={v.relocation} />}
        {last && <p className={`notice${last.state === "failed" ? " danger" : " info"}`}>{lastRelocationText(last, v.path)}</p>}
      </Section>
      <PreviousDirs view={v} />
      {moving && <RelocateDialog view={v} onClose={() => setMoving(false)} />}
    </>
  );
}
