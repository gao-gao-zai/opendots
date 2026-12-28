// SPDX-License-Identifier: GPL-3.0-or-later
import { CONFIG_FIELDS, ConfigField, requestedConfigChange, validConfigValue, type Delivery } from "@opendots/contracts";
import { z } from "zod";
import { guideDescription, guideInput, readGuide } from "../agent-guide/guide.ts";
import { HttpError } from "../http/errors.ts";
import type { ConfigChanges } from "./service.ts";

const diagnose = z.strictObject({});
const read = z.strictObject({ field: ConfigField });
const operationId = /(?<![\da-z-])[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?![\da-z-])/gi;

// Operation identifiers are for the local grant check. Never require a model
// to echo them or feed the user's lookup back into later context.
export function maskReceiptIds(text: string) {
  return /配置|回执|操作|提议|授权/.test(text) ? text.replace(operationId, "[本地操作编号]") : text;
}

const propose = read.extend({ value: z.union([z.number(), z.boolean(), z.string().max(32), z.null()]) })
  .refine(({ field, value }) => validConfigValue(field, value));
const denied = "无法执行该请求。每轮仅可查手册或操作一个获准字段。请在主控核对任务、授权和参数。";

/** 受管 API 轮次只允许一次调用，按当前任务裁剪定义，执行前重新校验。没有工具循环或附加模型请求。 */
export function managedTools(dl: Delivery, service?: ConfigChanges) {
  const fields = service?.fields(dl) ?? [];
  const request = requestedConfigChange(dl.text);
  const tool = (name: string, description: string, input: z.ZodType) => ({
    name, description, parameters: z.toJSONSchema(input, { target: "draft-7" }),
  });
  const tools = [tool("read_guide", guideDescription, guideInput)];
  if (service?.canDiagnose(dl)) tools.push(tool("queue_diagnose", "只读诊断本单执行器为何排队。询问慢或排队原因时优先使用，不改配置。", diagnose));
  if (fields.length) {
    const field = z.enum(fields);
    tools.push(tool("config_read", "查看本次授权的实际生效值、来源、约束和版本。", read.extend({ field })),
      tool("config_receipt", "用户提供唯一的本地操作编号时核对本任务、本版本和本字段的提议、保存状态与当前读回值。仅填写字段，平台从原文读取编号。", read.extend({ field })));
    if (request && fields.includes(request.field)) {
      const info = CONFIG_FIELDS[request.field];
      tools.push(tool("config_propose", "仅提议用户指定的" + info.label + (info.unit ? "，单位" + info.unit : "") +
        "。只生成差异，需主控本人确认。", read.extend({ field: z.literal(request.field), value: z.literal(request.value) })));
    }
  }
  // Static documentation only. Never send settings, grant IDs, receipts
  // or previous tool responses to the model to create a second turn.
  const guidance = request && fields.includes(request.field)
    ? readGuide({ chapter: "settings", query: "| `" + request.field + "` |" })
      .split("\n").slice(0, 4).join("\n").slice(0, 600)
    : undefined;
  return {
    tools, guidance,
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
          const parsed = read.safeParse(args);
          if (parsed.success && fields.includes(parsed.data.field)) {
            const ids = dl.text.match(operationId);
            if (ids?.length === 1 && /配置|回执|操作|提议|授权/.test(dl.text))
              return service.receipt(dl, parsed.data.field, ids[0]!.toLowerCase());
          }
        }
        if (name === "config_propose") {
          const parsed = propose.safeParse(args);
          if (parsed.success && request && parsed.data.field === request.field && parsed.data.value === request.value)
            return service.tool(dl, parsed.data.field, parsed.data.value);
        }
      } catch (error) {
        if (error instanceof HttpError && error.code === "bad_request") return error.message;
      }
      return denied;
    },
  };
}
