// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

export const ConfigField = z.enum([
  "patrolIntervalMin", "patrol.intervalMin", "maxConcurrentAgents", "maxConcurrentHostAgents",
  "info.maxConcurrent", "info.maxQueuedPerDot",
]);
export type ConfigField = z.infer<typeof ConfigField>;

/** 这些标识是固定选项。带点的标识也不能作为任意配置路径使用。 */
export const CONFIG_FIELDS = {
  patrolIntervalMin: {
    label: "负责本单的 Dot 巡检间隔", unit: "分钟",
    impact: "仅调整该 Dot 的后续巡检。更频繁的巡检可能增加模型费用。",
  },
  "patrol.intervalMin": {
    label: "全局默认巡检间隔", unit: "分钟",
    impact: "影响所有沿用默认值的专业 Dot 的后续巡检，保留各自的覆盖值。缩短间隔可能增加模型费用。",
  },
  maxConcurrentAgents: {
    label: "全局 Agent 并发上限", unit: "个",
    impact: "影响所有项目后续调度，可能增加费用。不会主动停止在途执行。",
  },
  maxConcurrentHostAgents: {
    label: "本机电脑任务并发上限", unit: "个",
    impact: "仅影响本机电脑任务的后续调度，仍受全局并发和写锁约束。调高可能增加费用和本机负载，不改变远端机器上限。",
  },
  "info.maxConcurrent": {
    label: "全局信息搜集并发上限", unit: "个",
    impact: "影响后续信息搜集调度，与 Agent 名额分开计算。调高可能立即启动排队任务并增加费用，调低不停止已有任务。",
  },
  "info.maxQueuedPerDot": {
    label: "全局每个 Dot 的信息搜集在途上限", unit: "个",
    impact: "所有 Dot 下次申请信息搜集时各自计数，含待审批、排队和运行中任务。调高可能增加费用，调低不取消已有任务。",
  },
} satisfies Record<ConfigField, { label: string; unit: string; impact: string }>;

const id = z.uuid();
export const ConfigChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("grant"), workOrderId: z.string().min(1).max(256), revision: z.int().positive(), field: ConfigField }),
  z.strictObject({ action: z.literal("revoke"), id }),
  z.strictObject({ action: z.literal("approve"), id, digest: z.string().regex(/^[a-f0-9]{64}$/), passphrase: z.string().min(1).max(4096).optional() }),
  z.strictObject({ action: z.literal("reject"), id }),
  z.strictObject({ action: z.literal("restore"), id }),
]);
export type ConfigChange = z.infer<typeof ConfigChange>;

export interface ConfigGrant {
  id: string;
  workOrderId: string;
  revision: number;
  dotId: string;
  field: ConfigField;
  /** Unix 毫秒。 */
  expires: number;
}

export interface ConfigOperation extends ConfigGrant {
  digest: string;
  before: number | null;
  after: number | null;
  effectiveBefore: number;
  effectiveAfter: number;
  status: "pending" | "expired" | "rejected" | "conflict" | "saved";
  /** 已提交且当前调度读取的配置仍等于写后版本。 */
  verified: boolean;
  /** 与保存回执分离。只有当前进程调度检查观察到写后版本才能标为匹配。 */
  runtime?: "waiting" | "matched" | "mismatch";
  restoreOf: string | null;
}

export interface ConfigView {
  grants: ConfigGrant[];
  operations: ConfigOperation[];
  compatible: boolean;
}
