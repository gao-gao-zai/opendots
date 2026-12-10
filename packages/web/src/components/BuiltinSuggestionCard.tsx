// SPDX-License-Identifier: GPL-3.0-or-later
import { BuiltinSuggestionAction, type Request } from "@opendots/contracts";
import { commands, useCommand } from "../api/commands.ts";
import { qk } from "../api/keys.ts";
import { links, navigate } from "../lib/router.ts";
import { requestData } from "../lib/requests.ts";
import { Button } from "./Button.tsx";
import { ErrorBox } from "./ui.tsx";

export function builtinSuggestionHref(r: Request): string | null {
  const parsed = BuiltinSuggestionAction.safeParse(requestData(r).action);
  if (!parsed.success || parsed.data.type === "none" || parsed.data.type === "reprobe") return null;
  return links.settings("runtimes", parsed.data.runtimeId) + "?suggestion=" + encodeURIComponent(r.id);
}
export function BuiltinSuggestionCard({ request: r }: { request: Request }) {
  const parsed = BuiltinSuggestionAction.safeParse(requestData(r).action);
  const action = parsed.success ? parsed.data : null;
  const response = useCommand((optionId: string) => commands.requestRespond(r.id, { optionId }), {
    invalidate: () => [qk.requests({ status: "pending" }), qk.requests({ status: "resolved" }), qk.runtimes()],
    onSuccess: (_out, optionId) => { const href = builtinSuggestionHref(r); if (optionId === "apply" && href) navigate(href); },
  });
  const pending = r.status === "pending" && r.responseCapability === "platform";
  return <section className="approval cv-req">
    <strong>轻量助手建议：{r.title}</strong>
    <div className="msg-text">{r.body}</div>
    <p className="muted small">由你决定；打开设置不会启用条目或保存预填值。</p>
    {pending ? <div className="approval-actions">
      {action && action.type !== "none" && <Button disabled={response.isPending} onClick={() => response.mutate("apply")}>
        {action.type === "reprobe" ? "重新检测" : action.type === "open_settings" ? "打开设置" : "打开运行时"}
      </Button>}
      <Button disabled={response.isPending} onClick={() => response.mutate("dismiss")}>忽略</Button>
    </div> : <p className="muted">{r.status === "resolved" ? "已处理" : "已失效"}</p>}
    <ErrorBox error={response.error} />
  </section>;
}
