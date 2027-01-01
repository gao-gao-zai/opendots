// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import type { ConversationSuggestion } from "@opendots/contracts";
import { chatDotDraft } from "./chatDotDraft.ts";
import { Button } from "../../components/Button.tsx";
import { links } from "../../lib/router.ts";
import { MainConsoleConfigDraft } from "../settings/MainConsoleConfigDraft.tsx";
import type { ConversationPlanChoice } from "./dialogue.ts";
const configLabels: Record<string, string> = {
  maxConcurrentAgents: "全局智能体并发", maxConcurrentHostAgents: "全局电脑任务并发",
  "patrol.intervalMin": "默认巡检间隔（分钟）", "info.maxConcurrent": "信息搜集并发",
  "info.maxPages": "信息搜集最大页数", "workspace.checkTimeoutMin": "工作区检查超时（分钟）",
  "workspace.initTimeoutMin": "工作区初始化超时（分钟）",
};

/** Model output is display data. Only a person's click opens an existing
 * review path; model output supplies no resource ID, permission or command. */
export function ConversationGuidance({ dotId, itemId, original, suggestion, blocked, onProposal }: {
  dotId: string; itemId: string; original: string; suggestion: ConversationSuggestion;
  blocked?: string | null; onProposal?: (choice: ConversationPlanChoice) => void;
}) {
  const [config, setConfig] = useState(false);
  if (suggestion.kind === "proposal" && chatDotDraft(original)) {
    return <section className="conversation-guidance guidance-create" aria-label="新建 Dot 建议" data-suggestion-kind="proposal">
      {blocked ? <span role="status">{blocked}</span> :
        <Button size="sm" icon="plus" disabled={!onProposal} onClick={() => onProposal?.({ id: itemId, original, draft: suggestion.draft })}>填写新建 Dot 表单</Button>}
    </section>;
  }
  return <section className="notice conversation-guidance" aria-label="回答后的下一步建议" data-suggestion-kind={suggestion.kind}>
    <p>下一步由你选择。建议尚未执行，原有授权和审批仍需核对。</p>
    <details><summary>核对本人原话与建议草案</summary>
      <p className="msg-text">本人原话 · {original}</p>
      {suggestion.kind === "proposal" && <p className="msg-text">模型建议草案 · {suggestion.draft}</p>}
    </details>
    {blocked ? <p role="status">{blocked}</p> : <>
      {suggestion.kind === "proposal" && <Button size="sm" disabled={!onProposal} onClick={() => onProposal?.({ id: itemId, original, draft: suggestion.draft })}>核对建议计划，尚不执行</Button>}
      {(suggestion.kind === "status" || suggestion.kind === "evidence" || suggestion.kind === "control") && <>
        <p>{suggestion.kind === "control" ? "请明确选择当前事项，再核对操作范围与当前版本。" : "请在本人可见活动中选择事项，核对已有记录和证据。"}</p>
        <a className="link" href={links.activity(dotId)}>打开活动并选择事项</a>
      </>}
      {(suggestion.kind === "config_help" || suggestion.kind === "config_edit") && <>
        <a className="link" href={links.settings("general")}>打开设置，手工核对</a>
        {suggestion.kind === "config_edit" && <>
          {suggestion.edit ? <>
            <p>建议字段 · {configLabels[suggestion.edit.field] ?? "公开配置字段"}；建议值 · {suggestion.edit.value}。尚未应用，请单独核对实际差异与影响。</p>
            <Button viewOnly size="sm" onClick={() => setConfig(value => !value)}>{config ? "收起建议配置" : "核对建议配置"}</Button>
            {config && <MainConsoleConfigDraft draft={suggestion.edit} />}
          </> : <>
            <p>未形成可核对的单项配置草案；可在原设置表单核对，或自行填写公开字段。</p>
            <Button viewOnly size="sm" onClick={() => setConfig(value => !value)}>{config ? "收起空白配置预览" : "打开空白配置预览"}</Button>
            {config && <MainConsoleConfigDraft />}
          </>}
        </>}
      </>}
      {suggestion.kind === "clarify" && <p>可继续在输入框说明对象、范围或条件。需要沿用这条回答时，选择「引用回复」或在本轮费用确认中附带问答。</p>}
    </>}
  </section>;
}
