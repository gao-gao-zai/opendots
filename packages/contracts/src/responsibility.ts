// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from "zod";

// 仅作推荐提示。授权和执行范围始终取自 Dot、资源及任务本身。
export const Responsibility = z.strictObject({
  version: z.number().int().nonnegative(),
  template: z.enum(["development", "computer", "research", "writing", "dedicated", "custom"]),
  examples: z.string().max(2000),
  exclusions: z.string().max(2000),
  defaultDuty: z.string().trim().max(80),
  defaultProjects: z.array(z.string().min(1)).max(200),
  defaultMachines: z.array(z.string().min(1).nullable()).max(101),
});
export type Responsibility = z.infer<typeof Responsibility>;
