// SPDX-License-Identifier: GPL-3.0-or-later
import { BuiltinSuggestionAction, type AgentRuntime } from "@opendots/contracts";
import { useState } from "react";
import { useRequests } from "../../api/queries.ts";
import { runtimeCommands } from "../../api/runtimes.ts";
import { useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { requestData } from "../../lib/requests.ts";
import { Button } from "../../components/Button.tsx";
import { ErrorBox } from "../../components/ui.tsx";

/** Validated, processed inbox suggestion; draft is saved only by this explicit user button. */
export function BuiltinSuggestionDraft({ rt }: { rt: AgentRuntime }) {
  const resolved = useRequests("resolved");
  const [saved, setSaved] = useState(false);
  const save = useCommand((name: string) => runtimeCommands.update(rt.id, { name }), {
    invalidate: () => [qk.runtimes()], onSuccess: () => setSaved(true),
  });
  const suggestionId = typeof window === "undefined" ? null : new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("suggestion");
  const request = resolved.data?.items.find((r) => r.id === suggestionId && r.kind === "builtin_suggestion" && r.status === "resolved" && (r.response as { optionId?: string } | null)?.optionId === "apply");
  const parsed = BuiltinSuggestionAction.safeParse(request && requestData(request).action);
  if (!parsed.success || parsed.data.type !== "open_settings" || parsed.data.runtimeId !== rt.id || !parsed.data.prefill || saved) return null;
  const name = parsed.data.prefill.name;
  return <div className="notice"><p>轻量助手建议的显示名：{name}。尚未保存；你也可以在下面手动修改。</p>
    <Button disabled={save.isPending} onClick={() => save.mutate(name)}>确认保存显示名</Button><ErrorBox error={save.error} />
  </div>;
}
