// SPDX-License-Identifier: GPL-3.0-or-later
import type { ModelRef, Settings } from "@opendots/contracts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { FieldRow, FormRows, NumberRow, SwitchRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { safeHref } from "../../lib/externalLink.ts";
import { links } from "../../lib/router.ts";
import { secretNameOk } from "./infoSettings.ts";
import { GroupSections, SaveBar, useSettingsSection } from "./SettingFields.tsx";
import type { SettingGroup } from "./settingsForm.ts";

const KEYS: readonly (keyof Settings)[] = ["approvalReview"];
export const REVIEW_GROUPS: SettingGroup[] = [{ title: "独立模型审核上限", fields: [
  { path: "approvalReview.timeoutSec", label: "单次审核超时（秒）", kind: "int", min: 5, max: 120, hint: "超时后拒绝本次请求" },
  { path: "approvalReview.maxRequestsPerDay", label: "每天最多审核", kind: "int", min: 1, max: 10_000, unit: "次" },
  { path: "approvalReview.dailyCostUsd", label: "审核每天花费上限（美元）", kind: "nullableNumber", min: 0.01, step: 0.01, hint: "留空表示不设；达到上限后拒绝本次请求" },
] }];

/** 原生审核不要求独立模型；仍校验已经填写的模型及独立审核上限。 */
export function approvalReviewProblems(review: Settings["approvalReview"]): string[] {
  const problems: string[] = [];
  const model = review.model;
  if (model) {
    if (!model.provider.trim() || !model.modelId.trim()) problems.push("审核模型：请填供应商和模型编号");
    if (model.baseUrl && !safeHref(model.baseUrl)) problems.push("审核模型：接口地址要以 http:// 或 https:// 开头");
    if (!secretNameOk(model.apiKeySecret)) problems.push("审核模型：密钥名不能有空格和斜杠");
    if (model.contextWindow !== null && (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)) problems.push("审核模型：上下文窗口必须是正整数");
  }
  if (!Number.isInteger(review.timeoutSec) || review.timeoutSec < 5 || review.timeoutSec > 120) problems.push("审核超时必须是 5～120 秒的整数");
  if (!Number.isInteger(review.maxRequestsPerDay) || review.maxRequestsPerDay < 1 || review.maxRequestsPerDay > 10_000) problems.push("每天审核次数必须是 1～10,000 的整数");
  if (review.dailyCostUsd !== null && (!Number.isFinite(review.dailyCostUsd) || review.dailyCostUsd <= 0)) problems.push("审核每天花费上限必须大于 0，或留空表示不设");
  return problems;
}

function ReviewModel({ model, onChange }: { model: ModelRef | null; onChange: (model: ModelRef | null) => void }) {
  const set = <K extends keyof ModelRef>(key: K, value: ModelRef[K]) => model && onChange({ ...model, [key]: value });
  const optional = (value: string) => value.trim() || null;
  return (
    <Section title="独立审核模型" desc="仅用于内置工具和已开启的派活审核，不用于 Codex/Claude 原生工具审核。直接调用 API，每次审核只发一次请求，不提供工具。接口地址和密钥名留空时，沿用对应供应商的配置。">
      <FormRows>
        {model ? <>
          <TextRow label="供应商" mono value={model.provider} onChange={(v) => set("provider", v)} />
          <TextRow label="模型编号" mono value={model.modelId} onChange={(v) => set("modelId", v)} />
          <TextRow label="接口地址" hint="可选，自定义接口填写 API 的基础地址" mono value={model.baseUrl ?? ""} onChange={(v) => set("baseUrl", optional(v))} />
          <TextRow label="密钥名" hint="填写密钥库里的名字，密钥值在供应商和密钥页面保存" mono value={model.apiKeySecret ?? ""} onChange={(v) => set("apiKeySecret", optional(v))} />
          <NumberRow label="上下文窗口" hint="留空使用模型默认值" unit="token" min={1} step={1} value={model.contextWindow} onChange={(v) => set("contextWindow", v)} />
          <TextRow label="推理强度" hint="可选" value={model.reasoning ?? ""} onChange={(v) => set("reasoning", optional(v))} />
          <FieldRow label="不设独立审核模型" hint="保留自动审核总开关；内置工具和已开启的派活审核因缺少模型而拒绝本次请求">
            <Button size="sm" variant="ghost" onClick={() => onChange(null)}>清除模型</Button>
          </FieldRow>
        </> : <FieldRow label="尚未设置独立审核模型" hint="不影响启用原生审核；内置工具和已开启的派活审核因缺少模型而拒绝本次请求">
          <Button size="sm" onClick={() => onChange({ provider: "anthropic", modelId: "", baseUrl: null, apiKeySecret: null, contextWindow: null, reasoning: null })}>设置模型</Button>
        </FieldRow>}
        <FieldRow label="供应商和密钥" hint="在这里配置供应商默认地址、密钥和模型单价">
          <ButtonLink size="sm" href={links.settings("providers")}>管理供应商和密钥</ButtonLink>
        </FieldRow>
      </FormRows>
    </Section>
  );
}

export function ApprovalReviewSettings() {
  const section = useSettingsSection(KEYS);
  const { settings, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  const review = form.approvalReview;
  const set = (next: Settings["approvalReview"]) => setForm({ ...form, approvalReview: next });
  const problems = approvalReviewProblems(review);
  return (
    <form className="form" onSubmit={(e) => {
      e.preventDefault();
      if (!problems.length && Object.keys(patch).length) section.save.mutate(patch);
    }}>
      <p className="set-note set-lead">自动审核默认关闭。启用后，Codex/Claude 工具优先复用原生审核；内置工具和可选的派活审核使用独立模型。只决定允许一次或拒绝本次，条件不足时直接拒绝并说明理由。</p>
      <Section title="自动审核" desc="总开关控制原生审核和独立模型审核。原生审核无需配置独立模型；启用后也会检查已有的待处理请求。">
        <FormRows>
          <SwitchRow label="启用自动审核" checked={review.enabled} onChange={(enabled) => set({ ...review, enabled })} />
          <FieldRow label="原生审核生效时机" hint="在新开或恢复 Agent 会话时生效，已有运行会话不会热切换。启用后已有的 Codex/Claude 待批准工具请求会直接拒绝并说明理由，不转人工。" />
          <FieldRow label="原生工具审核" hint="Codex/Claude 使用各自支持的原生审核能力，不调用下方配置的独立模型。能力与费用取决于运行环境、版本和认证方式，不保证所有环境支持或免费；不支持、审核失败或结论不确定时拒绝，不静默转人工。" />
          <SwitchRow label="同时自动审核派活请求" hint="总开关启用后生效。独立模型会结合实际联网、完全访问、运行机器和任务范围，决定是否允许这一次派活。" checked={review.reviewSpawns} onChange={(reviewSpawns) => set({ ...review, reviewSpawns })} />
          <FieldRow label="平台权限边界" hint="工具操作只批准一次，不会批准整个会话。派活和权限上限继续由平台控制；提高权限上限、授权新机器和其他平台审批不在自动审核范围。未开启派活审核时，派活请求仍由你处理。第三方或不支持的工具协议不会因此获得自动放行。" />
          <FieldRow label="独立审核的数据与费用" hint="内置工具及已开启的派活审核会向所选模型发送脱敏后的用户指令、任务简报、工具参数和权限上下文，并产生额外 API 模型费用。未配置模型时拒绝这类请求。" />
          <FieldRow label="条件不足即拒绝" hint="审核失败、超时、结论不确定、权限条件变化或达到上限时，拒绝本次请求，不新增待人工请求。有安全拒绝选项时向 Agent 回复；否则关闭请求并停止仍有效的 Agent，不猜测协议选项。" />
          <FieldRow label="人工抢先处理" hint="审核期间你也可以直接作决定；已处理或失效的请求不会被旧审核结论覆盖。" />
          <FieldRow label="独立模型费用保护" hint="下方次数、超时和金额上限用于独立模型审核，不代表原生审核费用上限。金额为软上限，最后一次审核可能略超出。设置金额上限时，模型单价、本次或当日已有审核费用未知都会拒绝本次请求；可在供应商配置单价。" />
        </FormRows>
      </Section>
      <ReviewModel model={review.model} onChange={(model) => set({ ...review, model })} />
      <GroupSections groups={REVIEW_GROUPS} form={form} setForm={setForm} />
      <SaveBar section={section} problems={problems} groups={REVIEW_GROUPS} />
    </form>
  );
}
