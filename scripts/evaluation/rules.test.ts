// SPDX-License-Identifier: GPL-3.0-or-later
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { directoryFor, methods, predict, score, type Label } from "./rules.ts";
import { evaluate, loadInputs, predictions } from "./run-rules.ts";
import { recommend } from "../../packages/web/src/pages/work-orders/goalDraft.ts";
const labels = () => JSON.parse(readFileSync(new URL("../../docs/v0.2.0/evaluation/routing-labels.development.json", import.meta.url), "utf8")) as Label[];
it("全部42开发题在覆盖账本中，留出题不可进入输入或标签", () => {
  const result = predictions();
  expect(result.rows).toHaveLength(42);
  expect(result.rows.every(row => /^[DSCHAR]0[1-7]$/.test(row.case_id))).toBe(true);
  expect(result.t24_enabled).toBe(false);
  expect(() => evaluate(result, [...labels(), { case_id: "D08", expected: [], reference: "forbidden" }])).toThrow(/holdout/);
});
it("hybrid逐探针直接等于当前生产recommend，调换目录顺序不改变三方案结果", () => {
  const { adapters, env } = loadInputs();
  for (const adapter of adapters) {
    const directory = directoryFor(env, adapter.overrides);
    for (const probe of adapter.probes) {
      expect(predict(directory, probe, "hybrid").selected).toBe(recommend(directory, probe.scope, probe.choice).dot?.id);
      for (const method of methods) expect(predict({ ...directory, dots: [...directory.dots].reverse() }, probe, method)).toEqual(predict(directory, probe, method));
    }
  }
});
it("标签只影响独立评分，不改变原始预测；支持率和错误类型各自保留分母", () => {
  const frozen = predictions(), before = JSON.stringify(frozen), key = labels();
  const report = evaluate(frozen, key);
  for (const total of report.totals)
    expect(total.correctSelection + total.correctAbstention + total.unsupported + total.errors.length).toBe(total.probeDenominator);
  expect(report.coverage.routingCases + report.coverage.notApplicable.length).toBe(42);
  const changed = key.map(label => label.case_id === "S01" ? { ...label, expected: [{ allowed: ["not-a-real-owner"], abstain: false }] } : label);
  expect(evaluate(frozen, changed).totals).not.toEqual(report.totals);
  expect(JSON.stringify(frozen)).toBe(before);
  expect(predictions()).toEqual(frozen);
});
it("错误分类区分不支持、错人、受阻仍选人和无必要弃权，不将缺能力当通过", () => {
  const allowed = { allowed: ["dev"], abstain: false }, blocked = { allowed: [], abstain: true };
  expect(score({ status: "unsupported", reason: "scope" }, allowed)).toBe("unsupported");
  expect(score({ status: "selected", selected: "writer", reason: "rule" }, allowed)).toBe("wrong_owner");
  expect(score({ status: "selected", selected: "dev", reason: "rule" }, blocked)).toBe("selection_when_blocked");
  expect(score({ status: "abstain", reason: "ambiguous" }, allowed)).toBe("unnecessary_abstention");
});
it("输入适配漂移、缺标签、重复样本均显式失败，不静默剔除", () => {
  const result = predictions();
  expect(() => evaluate({ ...result, hashes: { ...result.hashes, adapters: "changed" } }, labels())).toThrow(/changed/);
  expect(() => evaluate(result, labels().slice(1))).toThrow(/cover/);
  expect(() => evaluate({ ...result, rows: [...result.rows.slice(1), result.rows[1]!] }, labels())).toThrow(/coverage/);
});
