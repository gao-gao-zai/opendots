// SPDX-License-Identifier: GPL-3.0-or-later
import { CONFIG_FIELDS, ConfigField, type Delivery } from "@opendots/contracts";
import { z } from "zod";
import { guideDescription, guideInput, readGuide } from "../agent-guide/guide.ts";
import { HttpError } from "../http/errors.ts";
import type { ConfigChanges } from "./service.ts";

const diagnose = z.strictObject({});
const read = z.strictObject({ field: ConfigField });
const receipt = read.extend({ id: z.uuid() });
const propose = read.extend({ value: z.int().nonnegative().nullable() }).refine(
  ({ field, value }) => value === null ? field === "patrolIntervalMin" : value > 0 || field === "info.maxPages",
);
const denied = "无法执行该请求。每轮仅可查手册或操作一个获准字段。请在主控核对任务、授权和参数。";

/** 受管 API 轮次只允许一次调用，按当前任务裁剪定义，执行前重新校验。没有工具循环或附加模型请求。 */
export function managedTools(dl: Delivery, service?: ConfigChanges) {
  // Text can only narrow an existing grant. Diagnostics must never become proposals
  // even if the model asks for a configuration change in the same turn.
  const diagnostic = /为什么|为何|怎么回事|(?:排队|很慢|这么慢|太慢).*(?:原因|怎么|[?？])|诊断|不要改|只查|\bwhy\b/iu.test(dl.text);
  const fields = diagnostic ? [] : service?.fields(dl) ?? [];
  const tool = (name: string, description: string, input: z.ZodType) => ({
    name, description, parameters: z.toJSONSchema(input, { target: "draft-7" }),
  });
  const tools = [tool("read_guide", guideDescription, guideInput)];
  if (service?.canDiagnose(dl)) tools.push(tool("queue_diagnose", "只读诊断本单执行器为何排队。询问慢或排队原因时优先使用，不改配置。", diagnose));
  if (fields.length) {
    const field = z.enum(fields);
    const canInherit = fields.includes("patrolIntervalMin");
    const canZero = fields.includes("info.maxPages");
    const value = z.int().min(canZero ? 0 : 1);
    const choices = fields.map(key => key + "（" + CONFIG_FIELDS[key].label + "，单位" + CONFIG_FIELDS[key].unit + "）").join("、");
    tools.push(tool("config_read", "查看本次授权的实际生效值、来源、约束和版本。", read.extend({ field })),
      tool("config_receipt", "仅凭用户提供的操作编号核对本任务、本版本和本字段的提议、保存状态与当前读回值。", receipt.extend({ field })),
      tool("config_propose", "仅用户明确要求更改且目标唯一时提议一项：" + choices +
        (canInherit ? "。仅 patrolIntervalMin 可用 null 恢复继承" : "") +
        (canZero ? "。仅 info.maxPages 可以设为 0" : "") + "。只生成差异，需主控本人确认。",
        read.extend({ field, value: canInherit ? value.nullable() : value })));
  }
  return {
    tools,
    invoke(name: string, args: unknown): string {
      if (name === "read_guide") {
        const parsed = guideInput.safeParse(args);
        return parsed.success ? readGuide(parsed.data) : denied;
      }
      if (!service || !tools.some(t => t.name === name)) return denied;
      try {
        if (name === "queue_diagnose" && diagnose.safeParse(args).success) return service.diagnose(dl);
        if (name === "config_read") {
          const parsed = read.safeParse(args);
          if (parsed.success && fields.includes(parsed.data.field)) return service.tool(dl, parsed.data.field);
        }
        if (name === "config_receipt") {
          const parsed = receipt.safeParse(args);
          if (parsed.success && fields.includes(parsed.data.field)) return service.receipt(dl, parsed.data.field, parsed.data.id);
        }
        if (name === "config_propose") {
          const parsed = propose.safeParse(args);
          if (parsed.success && fields.includes(parsed.data.field)) return service.tool(dl, parsed.data.field, parsed.data.value);
        }
      } catch (error) {
        if (error instanceof HttpError && error.code === "bad_request") return error.message;
      }
      return denied;
    },
  };
}
