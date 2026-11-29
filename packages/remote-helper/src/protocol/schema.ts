// SPDX-License-Identifier: GPL-3.0-or-later
// 控制帧的 zod schema（m7-spec 3.6"校验"）：两边对每条 JSON 都校验，server 包引用这里。
// 助手是不可信的一方：本机对它发来的 HELLO、RES、EVT、OPEN、RST 都按这里校验，不合格按协议错误断开。
// 各 op 的参数和结果 schema 由实现那个 op 的块往 OP_SCHEMAS 里加（H2、C2、G1、R1……）；H1 只放协议本身的 cancel。
import { posix } from "node:path";
import { z } from "zod";
import { LIMITS, PROTOCOL_VERSION } from "./constants.ts";

// ---- 基本类型 ----

const hex = (len: number) => z.string().regex(new RegExp(`^[0-9a-f]{${len}}$`), `应是 ${len} 位小写十六进制`);

/** sha256 的十六进制（助手版本、runner 的哈希、machine-id 的哈希）。 */
export const sha256Hex = hex(64);
/** boot id：/proc/sys/kernel/random/boot_id 去掉连字符，32 位十六进制。 */
export const bootIdHex = hex(32);
/** 实例编号（3.4）：run.sh 用 case 核对只含十六进制。 */
export const instanceIdSchema = z.string().regex(/^[0-9a-f]{16,64}$/, "实例编号应是 16～64 位小写十六进制");

/** 不含 NUL、回车、换行的字符串。 */
const noCtl = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !/[\0\r\n]/.test(s), "不能含 NUL、回车、换行");

/**
 * 服务器上的路径（3.5 事实校验表）：posix 绝对路径，`path.posix.normalize` 后不变、不带尾斜杠，
 * 不含 NUL、换行、`..` 段，长度 ≤ 4096。
 */
export const posixPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(isCanonicalPosixPath, "应是规范化的 posix 绝对路径（不带尾斜杠，不含 NUL、换行、.. 段）");

export function isCanonicalPosixPath(p: string): boolean {
  if (p.length === 0 || p.length > 4096) return false;
  if (/[\0\r\n]/.test(p)) return false;
  if (!p.startsWith("/")) return false;
  if (posix.normalize(p) !== p) return false;
  if (p !== "/" && p.endsWith("/")) return false;
  return !p.split("/").includes("..");
}

/** 环境变量名（3.5）。 */
export const envNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "环境变量名不合格").max(256);

/** 本机的进程记录编号（`prc_<uuidv7>`）。助手不解析，只原样带回；本机只认自己库里有的（4.4 第 4 条）。 */
export const processIdSchema = z.string().regex(/^[A-Za-z0-9_:-]{1,128}$/, "进程编号不合格");

/** 临时目录名（`tmp/agents/<名字>`、`tmp/runs/<作业>`）：一层目录名。 */
export const tmpNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,128}$/, "临时目录名不合格")
  .refine((s) => s !== "." && s !== "..", "临时目录名不能是 . 或 ..");

const procIds = z.array(processIdSchema).max(10_000);

// ---- HELLO ----

/** 本机报的限额：必须和助手内置的一样（两边是同一份代码打出来的，3.5 的版本核对保证）。 */
export const limitsSchema = z
  .object({
    maxDataFrame: z.number().int().positive(),
    maxControlJson: z.number().int().positive(),
    maxProcChannels: z.number().int().positive(),
    maxIngressChannels: z.number().int().positive(),
    maxTotalBuffer: z.number().int().positive(),
    initialWindow: z.number().int().positive(),
  })
  .strict();

/** 机器设置里给助手的部分（12.1 的 settings）。代理的值只经这里给助手，不进别处。 */
export const helperSettingsSchema = z
  .object({
    paths: z
      .object({
        node: posixPathSchema.optional(),
        git: posixPathSchema.optional(),
        codex: posixPathSchema.optional(),
        claude: posixPathSchema.optional(),
      })
      .strict(),
    proxy: z
      .object({
        https: noCtl(4096).optional(),
        http: noCtl(4096).optional(),
        all: noCtl(4096).optional(),
        noProxy: noCtl(4096).optional(),
      })
      .strict(),
    /** 要继承的服务器环境变量名，只有名字（8.2）。 */
    inheritEnv: z.array(envNameSchema).max(512),
  })
  .strict();

/** 本机发的 HELLO（3.5"握手"）。 */
export const localHelloSchema = z
  .object({
    protocol: z.literal(PROTOCOL_VERSION),
    instanceId: instanceIdSchema,
    limits: limitsSchema,
    settings: helperSettingsSchema,
    /** `claude-runner.mjs` 的 sha256，助手起 runner 前核对；还没传 runner 时为 null。 */
    claudeRunnerHash: sha256Hex.nullable(),
    /** 临时目录的保留名单（4.4 第 3 步、`fs.pruneTmp`）。 */
    keepTmp: z
      .object({
        agents: z.array(tmpNameSchema).max(10_000),
        runs: z.array(tmpNameSchema).max(10_000),
      })
      .strict(),
  })
  .strict();
export type LocalHello = z.infer<typeof localHelloSchema>;

/** 进程隔离方式（4.1）。 */
export const ISOLATION_MODES = ["systemd-user", "systemd-system", "cgroup", "pgroup"] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

/** 上一次留下的进程的清理结果（4.4 第 3 步）。 */
export const cleanupResultSchema = z.object({ gone: procIds, stuck: procIds, unknown: procIds }).strict();
export type CleanupResult = z.infer<typeof cleanupResultSchema>;

/** 助手回的 HELLO。 */
export const helperHelloSchema = z
  .object({
    protocol: z.literal(PROTOCOL_VERSION),
    /** 助手自己文件内容的 sha256，就是助手版本（3.5）。 */
    helperVersion: sha256Hex,
    bootId: bootIdHex,
    identity: z
      .object({
        machineIdHash: sha256Hex,
        uid: z.number().int().min(0).max(0xffff_ffff),
      })
      .strict(),
    isolation: z.enum(ISOLATION_MODES),
    /**
     * 转发端口（第 5 节）：1024～65535。`isFetchBadPort` 的禁用表由本机另查（表在 server 包里）。
     * 转发由 R1 块做，之前为 null。
     */
    forwardPort: z.number().int().min(1024).max(65535).nullable(),
    cleanup: cleanupResultSchema,
  })
  .strict();
export type HelperHello = z.infer<typeof helperHelloSchema>;

// ---- REQ / RES / EVT ----

/** 助手的操作（3.6 的表）。 */
export const OPS = [
  "proc.spawn",
  "proc.terminate",
  "proc.forget",
  "proc.list",
  "git.run",
  "fs.statBatch",
  "fs.realpath",
  "fs.list",
  "fs.mkdirp",
  "fs.removeManaged",
  "fs.writeManaged",
  "fs.pruneTmp",
  "ws.read",
  "ws.docDiff",
  "ws.copyIgnored",
  "ws.removeWorktreeDir",
  "ws.unlockIndex",
  "ws.probeProject",
  "hostEnv.prepare",
  "hostEnv.validate",
  "hostEnv.clean",
  "hostEnv.view",
  "project.clone",
  "sandbox.probe",
  "claude.installSdk",
  "facts.refresh",
  "cancel",
] as const;
export type Op = (typeof OPS)[number];

/** 请求编号：本机在每条连接上从 1 递增分配。 */
export const requestIdSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const reqSchema = z
  .object({
    id: requestIdSchema,
    op: z.enum(OPS),
    params: z.unknown(),
  })
  .strict();
export type Req = z.infer<typeof reqSchema>;

/** 错误码：小写字母、数字、下划线。 */
export const errorCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, "错误码不合格");

export const resSchema = z.discriminatedUnion("ok", [
  z.object({ id: requestIdSchema, ok: z.literal(true), result: z.unknown() }).strict(),
  z
    .object({
      id: requestIdSchema,
      ok: z.literal(false),
      error: z.object({ code: errorCodeSchema, message: z.string().max(4096) }).strict(),
    })
    .strict(),
]);
export type Res = z.infer<typeof resSchema>;

/** 事件：`{event, ...}`。具体事件的字段由发它的块另加 schema。 */
export const evtSchema = z.looseObject({ event: z.string().regex(/^[a-z][A-Za-z0-9.]{0,63}$/, "事件名不合格") });
export type Evt = z.infer<typeof evtSchema>;

export const openSchema = z.object({ kind: z.literal("ingress") }).strict();
export type Open = z.infer<typeof openSchema>;

export const rstSchema = z.object({ reason: z.string().max(1024) }).strict();
export type Rst = z.infer<typeof rstSchema>;

/** 协议层的错误码（各 op 自己的错误码另定）。 */
export const RPC_ERROR = {
  /** 参数不合格。 */
  badParams: "bad_params",
  /** 助手不认识或还没实现的 op。 */
  unsupportedOp: "unsupported_op",
  /** 被 `cancel` 取消了。 */
  cancelled: "cancelled",
  /** 结果超过控制 JSON 的上限。 */
  resultTooLarge: "result_too_large",
  /** 结果不合 schema（助手自己的错）。 */
  badResult: "bad_result",
  /** 其他失败。 */
  failed: "failed",
} as const;

// ---- 各 op 的 schema ----

export interface OpSchema {
  params: z.ZodType;
  result: z.ZodType;
}

/** 已经定了 schema 的 op。没在这里的 op，助手照样转给处理函数（参数不校验），本机不校验结果：实现那个 op 的块要补上。 */
export const OP_SCHEMAS: Partial<Record<Op, OpSchema>> = {
  /** 取消一个还没回的请求。被取消的请求照样会回一条 RES（`cancelled`）。 */
  cancel: {
    params: z.object({ id: requestIdSchema }).strict(),
    result: z.object({ cancelled: z.boolean() }).strict(),
  },
};

/** 两边内置的限额（HELLO 里本机报的必须等于这个）。 */
export function limitsEqual(a: z.infer<typeof limitsSchema>, b: typeof LIMITS = LIMITS): boolean {
  return (Object.keys(b) as (keyof typeof LIMITS)[]).every((k) => a[k] === b[k]);
}
