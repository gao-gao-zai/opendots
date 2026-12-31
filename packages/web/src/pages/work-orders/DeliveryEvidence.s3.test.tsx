// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { type WorkOrderDetail, type ManagedOrder } from "@opendots/contracts";
import { ssr } from "../../test/ssr.ts";
import { workOrder } from "../../test/m2-f-fixtures.ts";
import { HistoryResult } from "./HistoryResult.tsx";
import { EvidenceControls } from "./EvidenceControls.tsx";
import { PlanBar, PlanProgress } from "./WorkOrderBits.tsx";
import { ManagedPanel } from "./ManagedPanel.tsx";

const m: ManagedOrder = { goalId: "g", goalTitle: "核对", revision: 1, members: ["wo_1"], scope: { kind: "materials" },
  dependsOn: [], paused: false, history: [], criteria: [{ id: "c", title: "资料完整", status: "passed", reviewedAt: "now", source: "owner", evidence: "private-proof" }] };
const order = { ...workOrder(), status: "completed", managed: m, agents: [], dotMails: [], infoTasks: [] } as WorkOrderDetail;
const neverAct = () => { throw Error("render must not send any command"); };
it("已完成与暂停结果可达只读追问，断线提示重新核对，不渲染原材料", () => {
  const html = ssr()(<HistoryResult order={order} disconnected={false} />);
  expect(html).toContain("追问这个结果");
  expect(html).toContain("核对已知结果");
  expect(html).not.toContain("private-proof");
  expect(ssr()(<HistoryResult order={order} disconnected />)).toContain("连接已中断");
});
it("来源控制明确清除当前引用的实际影响，已失效证据无再批准入口", () => {
  const html = ssr()(<EvidenceControls order={order} criterion={m.criteria[0]!} disconnected={false} pending={false} send={neverAct} />);
  expect(html).toContain("标记证据过期");
  expect(html).toContain("清除当前证据引用");
  expect(html).not.toContain("private-proof");
  const cleared = { ...m.criteria[0]!, evidenceClearedAt: "now" };
  expect(ssr()(<EvidenceControls order={order} criterion={cleared} disconnected={false} pending={false} send={neverAct} />)).toBe("");
});
it.each(["passed", "failed", "pending", "na"] as const)("原任务详情始终挂载历史结果核对入口，%s 过期依据正文不再展示", status => {
  const expired = { ...order, managed: { ...m, criteria: [{ ...m.criteria[0]!, status, evidenceExpiredAt: "now" }] } };
  const html = ssr()(<ManagedPanel wo={expired} m={expired.managed} />);
  expect(html).toContain("追问这个结果");
  expect(html).toContain("证据已标记过期");
  expect(html).not.toContain("private-proof");
});

it.each(["evidenceExpiredAt", "evidenceClearedAt"] as const)("S3 %s invalidates the same verdict in list, header and detail", field => {
  const snapshot = { ...order, managed: { ...m, criteria: [{ ...m.criteria[0]!, [field]: "now" }] } };
  const render = ssr();
  expect(render(<PlanBar wo={order} />)).toContain("width:100%");
  const bar = render(<PlanBar wo={snapshot} />);
  expect(bar).toContain("width:0%");
  expect(bar).toContain("0 / 1");
  expect(render(<PlanProgress wo={snapshot} />)).toContain("验收 0/1");
  expect(render(<ManagedPanel wo={snapshot} m={snapshot.managed} />)).toContain("验收清单 · 0 / 1 已通过");
});
