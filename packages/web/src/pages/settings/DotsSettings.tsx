// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → Dot：修改已有 Dot 的配置；清除泄露内容（D-134）。
import { useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { commands, useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { useArchivedDots, useDots } from "../../api/queries.ts";
import { qk } from "../../api/keys.ts";
import { friendlyTime } from "../dots/time.ts";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { DotStateBadge } from "../../components/DotState.tsx";
import { FormRows, TextAreaRow } from "../../components/fields.tsx";
import { Row, Rows, Section } from "../../components/Layout.tsx";
import { Avatar } from "../../components/Status.tsx";
import { Empty, ErrorBox, JsonFold, Loading } from "../../components/ui.tsx";
import { splitLines } from "../../lib/format.ts";
import { links } from "../../lib/router.ts";
import { dotRole, label, t } from "../../i18n/zh.ts";
import { brainSummary } from "../dots/brainForm.ts";
import { DotForm } from "../dots/DotForm.tsx";
import { sortDots } from "../dots/DotsPage.tsx";

export function DotsSettings({ itemId }: { itemId: string | null }) {
  const dots = useDots();
  const list = sortDots(dots.data?.items ?? []);
  const selected = itemId === null ? list[0] : list.find((d) => d.id === itemId);
  if (dots.isPending) return <Loading />;
  if (dots.error) return <ErrorBox error={dots.error} />;
  if (list.length === 0) return (
    <>
      <Empty>还没有可用的 Dot。到 <a href={links.newDot()}>Dot 对话页</a>新建一个。</Empty>
      <ArchivedDots />
    </>
  );
  return (
    <>
      <Section title="Dot" count={list.length}>
        <FormRows>
          <Rows>
            {list.map((d) => (
              <Row
                key={d.id}
                href={links.settings("dots", d.id)}
                selected={d.id === selected?.id}
                lead={<Avatar name={d.name} />}
                title={d.name}
                sub={`${d.role === "chief" ? label(dotRole, d.role) : [d.charter.split("\n")[0] || "未填职责", d.projectIds.length + " 个项目", d.allowHostAgents ? "电脑已启用" : "电脑未启用"].join(" · ")} · ${d.model ? `${d.model.provider}/${d.model.modelId}` : brainSummary(d.brain, null)}`}
                status={<DotStateBadge dot={d} />}
                chevron
              />
            ))}
          </Rows>
        </FormRows>
      </Section>
      {selected ? (
        <>
          <div className="set-item-head">
            <h2>{selected.name}</h2>
            <a href={links.dot(selected.id)} className="link small">
              打开对话
            </a>
          </div>
          <p className="set-item-note">名字、职责说明和编排指引写在会话的系统提示词里，新开会话后才生效。</p>
          <DotForm key={selected.id} dot={selected} />
          {selected.role !== "chief" && <ArchiveDot key={`archive-${selected.id}`} id={selected.id} name={selected.name} />}
        </>
      ) : <Empty>该 Dot 已归档或不存在，请重新选择。</Empty>}
      <ArchivedDots />
    </>
  );
}

function ArchiveDot({ id, name }: { id: string; name: string }) {
  const [open, setOpen] = useState(false);
  const archive = useCommand(() => commands.dotArchive(id), {
    invalidate: () => [qk.dot(id), qk.dots(), qk.archivedDots(), qk.hierarchy(), qk.dotSessions(id), qk.schedules(), qk.requests(), qk.merges()],
    onSuccess: () => setOpen(false),
  });
  return (
    <Section title="归档 Dot" desc="请先结束任务单、处理请求，等消息和交接说明送达，并归档所有 Agent。">
      <Button onClick={() => setOpen(true)} disabled={archive.isPending}>归档「{name}」</Button>
      <ConfirmDialog
        open={open}
        title={`归档「${name}」？`}
        confirmLabel="确认归档"
        pending={archive.isPending}
        error={archive.error}
        onCancel={() => { setOpen(false); archive.reset(); }}
        onConfirm={() => archive.mutate()}
      >
        <p>这会结束当前会话，删除它的全部定时任务，撤销待批的定时任务申请，并停止投递剩余通知。</p>
        <p>如果还有待你确认的“不跑检查直接合并”申请，也会一并撤销。不会合并或删除分支。</p>
        <p>历史对话、记忆和费用记录会保留。归档后不能恢复，也不能重新打开它名下的 Agent。</p>
      </ConfirmDialog>
    </Section>
  );
}

function ArchivedDots() {
  const archived = useArchivedDots();
  if (archived.error) return <ErrorBox error={archived.error} />;
  const list = archived.data?.items ?? [];
  if (!list.length) return null;
  return (
    <Section title="已归档的 Dot" count={list.length}>
      <Rows>
        {list.map((d) => (
          <Row key={d.id} href={links.dot(d.id)} title={d.name} sub={d.archivedAt ? `${friendlyTime(d.archivedAt)} 归档 · 查看历史对话` : "查看历史对话"} chevron />
        ))}
      </Rows>
    </Section>
  );
}

/**
 * 清除报错之后（比如记忆仓库的 git 历史没重建完，409）：库和文件可能已经改写过，但没有 leak.purged（m3-spec 3.7：
 * 重建完才发布），事件流不会让缓存失效。这一页自己把缓存全部作废，重新读到的是脱敏后的内容（审查补充）。
 * 别的标签页要等再清除一次成功、收到 leak.purged。
 */
export function invalidateAfterPurgeError(queryClient: QueryClient): void {
  void queryClient.invalidateQueries();
}

export function PurgeLeak() {
  const { queryClient } = useServices();
  const [values, setValues] = useState("");
  const [names, setNames] = useState("");
  const purge = useCommand((v: { values: string[]; names: string[] }) => commands.purgeLeak(v.values, v.names), {
    onSuccess: () => {
      setValues("");
      setNames("");
    },
  });
  const v = splitLines(values);
  const n = splitLines(names.replaceAll(",", "\n"));
  const [confirm, setConfirm] = useState(false);
  return (
    <Section
      title="清除泄露"
      desc={
        <>
          有密钥或敏感内容被写进了事件、对话或输出文件里时，用这里清除：平台把所有包含它的事件和文件原地改写成脱敏版本，并留下一条记录。
          <strong>改写不可撤销。</strong>
        </>
      }
    >
      <div className="set-stack">
        <FormRows>
          <TextAreaRow label="泄露的值" hint="每行一个，原样匹配。提交后输入框会清空。" value={values} onChange={setValues} rows={4} mono />
          <TextAreaRow label="密钥名" hint="每行一个或用逗号分隔：按保存的密钥当前的值清除" value={names} onChange={setNames} rows={2} mono />
        </FormRows>
        <ErrorBox error={purge.error} />
        <div className="actions-row">
          <Button disabled={purge.isPending || (!v.length && !n.length)} onClick={() => setConfirm(true)}>
            清除泄露内容
          </Button>
          {purge.isPending && <span className="muted small">正在改写…</span>}
        </div>
        {purge.data && (
          <div className="set-result">
            已完成。
            <JsonFold value={purge.data.result ?? purge.data} summary="结果" />
          </div>
        )}
      </div>
      <ConfirmDialog
        open={confirm}
        title={t.settings.purgeTitle}
        confirmLabel="确认改写"
        pending={purge.isPending}
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          purge.mutate({ values: v, names: n }, { onError: () => invalidateAfterPurgeError(queryClient) });
        }}
      >
        <p>{t.settings.purgeBody}</p>
        <p className="muted small">
          {v.length > 0 && `${v.length} 个值`}
          {v.length > 0 && n.length > 0 && "、"}
          {n.length > 0 && `${n.length} 个密钥名`}
        </p>
      </ConfirmDialog>
    </Section>
  );
}
