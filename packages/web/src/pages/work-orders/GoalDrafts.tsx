// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { GoalFollowUp } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { blankItem, type ItemDraft } from "./goalDraft.ts";
import { GoalContinuation } from "./GoalContinuation.tsx";
import { links } from "../../lib/router.ts";

type Descriptor = { goalId: string; version: string; title: string; expires: string };
type SavedDraft = GoalFollowUp & { items: (ItemDraft | { registered: string })[]; questions: string[] };
type Result = { title?: string; stale: boolean; draft: SavedDraft };

export function draftItems(items: ItemDraft[], created: Record<number, string>) {
  return items.map((x, i) => created[i] ? { registered: created[i]! } : {
    scope: x.scope, dotId: x.dotId, title: x.title, description: x.description,
    criteria: x.criteria, duty: x.duty, dependsOn: x.dependsOn, waitFor: x.waitFor,
    steps: x.steps, criterionRules: x.criterionRules, questions: x.questions,
  });
}

export function ResumeDrafts() {
  const { api } = useServices();
  const [list, setList] = useState<Descriptor[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [opened, setOpened] = useState<(Result & { version: string }) | null>(null);
  const [remove, setRemove] = useState("");
  async function access(action: "list" | "read" | "delete", row?: Descriptor) {
    setBusy(true); setError(""); setOpened(null); setRemove("");
    const body = { action, goalId: row?.goalId, version: row?.version };
    try {
      if (action === "read" && row) {
        const result = await api.post<Result>("/goals/drafts", body);
        setOpened({ ...result, version: row.version });
      } else {
        if (action === "delete") await api.post("/goals/drafts", body);
        setList((await api.post<{ drafts: Descriptor[] }>("/goals/drafts", { action: "list" })).drafts);
      }
    } catch { setError("草稿可能已变更或过期，请刷新草稿列表并核对原目标。"); }
    finally { setBusy(false); }
  }
  const created: Record<number, string> = {};
  const items = opened?.draft.items.map((x, i) => {
    if (!("registered" in x)) return x;
    created[i] = x.registered;
    return blankItem();
  }) ?? [];
  return <>
    <Button viewOnly disabled={busy} onClick={() => void access("list")}>{list ? "刷新草稿列表" : "恢复待办草稿"}</Button>
    {error && <p role="alert">{error}</p>}
    {list && <section>
      {!list.length && <p>本会话没有可恢复的草稿。</p>}
      {list.map(row => <div key={row.version}>
        {row.title} · {row.goalId} · 最晚 {new Date(row.expires).toLocaleString()} 到期
        <Button viewOnly disabled={busy} onClick={() => void access("read", row)}>核对并恢复</Button>
        <Button disabled={busy} onClick={() => remove === row.version ? void access("delete", row) : setRemove(row.version)}>
          {remove === row.version ? "确认删除草稿，保留已登记任务" : "删除草稿"}
        </Button>
      </div>)}
      <Button viewOnly disabled={busy} onClick={() => { setList(null); setOpened(null); setRemove(""); }}>收起草稿</Button>
    </section>}
    {opened && (opened.stale ? <section>
      <p role="alert">成员或版本已变化。仅供复制核对，不会再次登记。</p>
      {items.map((x, i) => created[i] ? <a key={i} href={links.workOrder(created[i]!)}>原第 {i + 1} 项</a> :
        <pre key={i} className="msg-text">原第 {i + 1} 项 · {JSON.stringify(x, null, 2)}</pre>)}
      {opened.draft.questions.map((q, i) => <p key={i}>{q}</p>)}
    </section> : <GoalContinuation title={opened.title!} initialItems={items} initialCreated={created}
      initialVersion={opened.version} initialRevisions={opened.draft.revisions}
      goalId={opened.draft.goalId} questions={opened.draft.questions}
      close={() => { setOpened(null); void access("list"); }} />)}
  </>;
}
