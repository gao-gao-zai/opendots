// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

export const ConfigField = z.enum(["patrolIntervalMin", "maxConcurrentAgents"]);
export type ConfigField = z.infer<typeof ConfigField>;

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
  restoreOf: string | null;
}

export interface ConfigView {
  grants: ConfigGrant[];
  operations: ConfigOperation[];
  compatible: boolean;
}
