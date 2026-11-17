// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → Dot：修改已有 Dot 的配置；清除泄露内容（D-134）。
import { useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { commands, useCommand } from "../../api/commands.ts";
import { useServices } from "../../api/services.ts";
import { useDots } from "../../api/queries.ts";
import { TextArea } from "../../components/fields.tsx";
import { ConfirmButton, Empty, ErrorBox, JsonFold, Loading, StatusBadge } from "../../components/ui.tsx";
import { splitLines } from "../../lib/format.ts";
import { links } from "../../lib/router.ts";
import { dotRole, dotStatus, label } from "../../i18n/zh.ts";
import { DotForm } from "../dots/DotForm.tsx";
import { sortDots } from "../dots/DotsPage.tsx";

export function DotsSettings({ itemId }: { itemId: string | null }) {
  const dots = useDots();
  const list = sortDots(dots.data?.items ?? []);
  const selected = list.find((d) => d.id === itemId) ?? list[0] ?? null;
  if (dots.isPending) return <Loading />;
  if (dots.error) return <ErrorBox error={dots.error} />;
  if (!selected) return <Empty>还没有 Dot。到 <a href={links.newDot()}>Dot 对话页</a>新建一个。</Empty>;
  return (
    <div className="two-col">
      <div className="card">
        <ul className="list">
          {list.map((d) => (
            <li key={d.id}>
              <a href={links.settings("dots", d.id)} className={d.id === selected.id ? "active" : undefined}>
                <div className="title">
                  <span>{d.name}</span>
                  {d.role === "chief" && <span className="tag">{label(dotRole, d.role)}</span>}
                </div>
                <div className="sub">
                  <StatusBadge status={d.status} text={label(dotStatus, d.status)} />
                  <span>{d.model.provider}/{d.model.modelId}</span>
                </div>
              </a>
            </li>
          ))}
        </ul>
      </div>
      <div>
        <div className="section-head" style={{ marginBottom: 10 }}>
          <h2>{selected.name}</h2>
          <a href={links.dot(selected.id)} className="small">打开对话</a>
        </div>
        <p className="muted small" style={{ marginTop: 0 }}>名字、职责说明和编排指引写在会话的系统提示词里，新开会话后才生效。</p>
        <DotForm key={selected.id} dot={selected} />
      </div>
    </div>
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
  return (
    <div className="form">
      <p className="muted" style={{ margin: 0 }}>
        有密钥或敏感内容被写进了事件、对话或输出文件里时，用这里清除：平台把所有包含它的事件和文件原地改写成脱敏版本，并留下一条记录。
        <strong>改写不可撤销。</strong>
      </p>
      <TextArea label="泄露的值" hint="每行一个，原样匹配。提交后输入框会清空。" value={values} onChange={setValues} rows={4} mono />
      <TextArea label="密钥名" hint="每行一个或用逗号分隔：按保存的密钥当前的值清除" value={names} onChange={setNames} rows={2} mono />
      <ErrorBox error={purge.error} />
      <div className="actions-row">
        <ConfirmButton disabled={purge.isPending || (!v.length && !n.length)} confirmText="确认改写" onConfirm={() => purge.mutate({ values: v, names: n }, { onError: () => invalidateAfterPurgeError(queryClient) })}>
          清除泄露内容
        </ConfirmButton>
        {purge.isPending && <span className="muted small">正在改写…</span>}
      </div>
      {purge.data && (
        <div className="card card-body">
          已完成。
          <JsonFold value={purge.data.result ?? purge.data} summary="结果" />
        </div>
      )}
    </div>
  );
}
