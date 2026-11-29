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

// ---- 进程（第 4 节，H2） ----

/** 运行记录的 `kind`（4.2）。 */
export const PROC_KINDS = ["agent", "check", "platform", "clone", "probe"] as const;
export type ProcKind = (typeof PROC_KINDS)[number];

const noNul = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !s.includes("\0"), "不能含 NUL");

/** 本机分配的进程通道编号：奇数。 */
export const procChannelIdSchema = z
  .number()
  .int()
  .min(1)
  .max(0xffff_ffff)
  .refine((n) => n % 2 === 1, "进程通道编号应是奇数");

/**
 * 助手里的容器（4.2）：`cgroup:<cgroup 目录>`（systemd 的 scope 或自建的 cgroup）或 `pgid:<进程组号>`。
 * 本机的进程记录写成 `remote:<机器编号>:<boot id>:<这个>`（12.4 第 2 条）。
 */
export const helperContainerSchema = z
  .string()
  .max(4200)
  .refine((s) => /^pgid:[1-9]\d{0,9}$/.test(s) || (s.startsWith("cgroup:/sys/fs/cgroup/") && isCanonicalPosixPath(s.slice("cgroup:".length))), "容器不合格");

/** 环境变量名的前缀（`ANTHROPIC_` 这种）：和变量名同样的字符，可以以 _ 结尾。 */
export const envPrefixSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "环境变量前缀不合格").max(128);

/** `proc.spawn` 的 `inherit`：要继承的变量名和前缀（只有名字，值不经连接）。 */
export const inheritEnvSchema = z
  .object({
    names: z.array(envNameSchema).max(512),
    prefixes: z.array(envPrefixSchema).max(64),
  })
  .strict();
export type InheritEnv = z.infer<typeof inheritEnvSchema>;

/**
 * `proc.spawn`：起一个受管进程（4.1、4.2）。
 * - 命令按 `env.PATH` 在服务器上解析（posix，不在 cwd 里找）；不经 shell。
 * - 三个通道是本机 `openChannel()` 开的奇数通道。stdin 通道：本机写、助手读（助手这头一开始就半关闭自己的写端，本机会收到一个 END，不用管）；
 *   stdout、stderr 通道：助手写，读完发 END。本机不往 stdout、stderr 通道写，可以一开始就 end()。
 * - 记录写好、fsync 之后才回成功。
 * - 进程树确认结束、stdout 和 stderr 都发完 END 之后，发事件 `proc.exited`。记录留着，等本机发 `proc.forget`。
 */
export const procSpawnParamsSchema = z
  .object({
    processId: processIdSchema,
    kind: z.enum(PROC_KINDS),
    command: noNul(4096).min(1),
    args: z.array(noNul(256 * 1024)).max(4096),
    cwd: posixPathSchema,
    /** 完整的环境变量（不继承助手的环境）。助手另加运行编号的标记 `OPENDOTS_RUN`（4.1）。 */
    env: z.record(envNameSchema, noNul(128 * 1024)).refine((e) => Object.keys(e).length <= 4096, "环境变量太多"),
    stdio: z
      .object({ stdin: procChannelIdSchema, stdout: procChannelIdSchema, stderr: procChannelIdSchema })
      .strict()
      .refine((s) => new Set([s.stdin, s.stdout, s.stderr]).size === 3, "三个通道编号不能重复"),
    /** clone 的临时目录（10.3）等：确认进程没了以后一起删。只许在 `clients/<实例编号>/` 下面。 */
    scratch: posixPathSchema.nullable(),
    /**
     * 要从服务器登录环境继承的变量（3.5、8.2、9.1）：本机只给名字和前缀，值由助手从内存里的登录环境（`$SHELL -lc 'env -0'`）填。
     * `env` 里已经有的不覆盖；NO_PROXY、no_proxy 并上回环地址。null 或不给是不继承。
     */
    inherit: inheritEnvSchema.nullable().optional(),
  })
  .strict();
export type ProcSpawnParams = z.infer<typeof procSpawnParamsSchema>;

export const procSpawnResultSchema = z
  .object({
    pid: z.number().int().min(1).max(0x7fff_ffff),
    /** /proc/<pid>/stat 的启动时间（开机以来的时钟滴答）。 */
    startTicks: z.number().int().min(0).nullable(),
    /** 折算成墙上时间，给本机的 `process.started.startedAtOs`。 */
    startedAtOs: z.string().max(64),
    container: helperContainerSchema,
    bootId: bootIdHex,
    /** 解析出来的命令的绝对路径（本机拼 commandLine 用）。 */
    file: posixPathSchema,
  })
  .strict();
export type ProcSpawnResult = z.infer<typeof procSpawnResultSchema>;

/** `proc.terminate`：杀整棵树，最多等 `timeoutMs`（默认 10 秒）。`exited` 为真是确认整棵树没了。 */
export const procTerminateParamsSchema = z
  .object({ processId: processIdSchema, timeoutMs: z.number().int().min(0).max(120_000).optional() })
  .strict();
export const procTerminateResultSchema = z.object({ exited: z.boolean() }).strict();

/** `proc.forget`：本机已经记了退出（`process.exited` 落库），删记录（连 scratch）。还在跑的回 `still_running`。 */
export const procForgetParamsSchema = z.object({ processId: processIdSchema }).strict();
export const procForgetResultSchema = z.object({ forgotten: z.boolean() }).strict();

export const PROC_STATES = ["running", "exited"] as const;
export const procListResultSchema = z
  .object({
    processes: z
      .array(
        z
          .object({
            processId: processIdSchema,
            kind: z.enum(PROC_KINDS),
            pid: z.number().int().min(1),
            container: helperContainerSchema,
            /** running：树还没确认结束；exited：已发过 `proc.exited`，等 `proc.forget`。 */
            state: z.enum(PROC_STATES),
          })
          .strict(),
      )
      .max(10_000),
  })
  .strict();

/** 事件 `proc.exited`：进程树确认结束（4.9 第 1 行）。 */
export const procExitedEvtSchema = z
  .object({
    event: z.literal("proc.exited"),
    processId: processIdSchema,
    code: z.number().int().nullable(),
    signal: z.string().max(32).nullable(),
  })
  .strict();
export type ProcExitedEvt = z.infer<typeof procExitedEvtSchema>;

/** `fs.pruneTmp`（D-170）：删本实例 `tmp/agents/`、`tmp/runs/` 下面不在保留名单上的目录。 */
export const fsPruneTmpParamsSchema = z
  .object({ agents: z.array(tmpNameSchema).max(10_000), runs: z.array(tmpNameSchema).max(10_000) })
  .strict();
export const fsPruneTmpResultSchema = z
  .object({
    /** 删掉的，`agents/<名字>`、`runs/<名字>`。 */
    removed: z.array(z.string().max(300)).max(20_000),
    failed: z.array(z.string().max(300)).max(20_000),
  })
  .strict();

/**
 * `fs.list`（只读，3.6 的表、8.4）：只列一层，最多 1000 个名字（按名字排序取前 1000 个，多了 `truncated`）。
 * 给拒绝读取清单现列 `CODEX_HOME` 下的 sqlite、`clients/` 下别的实例用。`path` 不存在回 `not_found`，不是目录回 `not_dir`。
 */
export const FS_LIST_MAX = 1000;
export const fsListParamsSchema = z.object({ path: posixPathSchema }).strict();
export const fsListResultSchema = z
  .object({
    entries: z
      .array(
        z
          .object({
            name: z
              .string()
              .min(1)
              .max(255)
              .refine((n) => n !== "." && n !== ".." && !/[/\0]/.test(n), "名字不合格"),
            type: z.enum(["file", "dir", "symlink", "other"]),
          })
          .strict(),
      )
      .max(FS_LIST_MAX),
    truncated: z.boolean(),
  })
  .strict();
export type FsListResult = z.infer<typeof fsListResultSchema>;

/** `fs.list` 的错误码。 */
export const FS_ERROR = { notFound: "not_found", notDir: "not_dir" } as const;

/**
 * `hostEnv.*`（m7-spec 3.6、11.2）：服务器上的电脑任务环境 `clients/<实例编号>/host-work/<短哈希>/env-N/{work,output,tmp}`。
 * 路径由助手按自己的实例目录算（本机只给 Agent 编号和环境代数），本机再按服务器的 home 和实例编号算一遍核对。
 */
export const hostEnvParamsSchema = z
  .object({
    agentId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, "Agent 编号不合格"),
    environmentGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type HostEnvParams = z.infer<typeof hostEnvParamsSchema>;
export const hostEnvPathsSchema = z
  .object({ root: posixPathSchema, cwd: posixPathSchema, outputDir: posixPathSchema, tmpDir: posixPathSchema })
  .strict();
export type HostEnvPaths = z.infer<typeof hostEnvPathsSchema>;
/** `hostEnv.view`：和本机的 inspectHostEnvironment 一样，目录丢了、不对不算错误，写在 state、error 里。 */
export const hostEnvViewResultSchema = hostEnvPathsSchema
  .extend({
    state: z.enum(["ready", "missing", "invalid"]),
    bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    error: z.string().max(8192).nullable(),
  })
  .strict();
export type HostEnvViewResult = z.infer<typeof hostEnvViewResultSchema>;
/** `hostEnv.prepare` / `validate` / `clean` 的错误码：目录丢了（missing），归属、类型不对（invalid），照本机的 HostEnvironmentError。 */
export const HOSTENV_ERROR = { missing: "env_missing", invalid: "env_invalid" } as const;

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
  "proc.spawn": { params: procSpawnParamsSchema, result: procSpawnResultSchema },
  "proc.terminate": { params: procTerminateParamsSchema, result: procTerminateResultSchema },
  "proc.forget": { params: procForgetParamsSchema, result: procForgetResultSchema },
  "proc.list": { params: z.object({}).strict(), result: procListResultSchema },
  "fs.pruneTmp": { params: fsPruneTmpParamsSchema, result: fsPruneTmpResultSchema },
  "fs.list": { params: fsListParamsSchema, result: fsListResultSchema },
  "hostEnv.prepare": { params: hostEnvParamsSchema, result: hostEnvPathsSchema },
  "hostEnv.validate": { params: hostEnvParamsSchema, result: hostEnvPathsSchema },
  "hostEnv.clean": { params: hostEnvParamsSchema, result: z.object({}).strict() },
  "hostEnv.view": { params: hostEnvParamsSchema, result: hostEnvViewResultSchema },
};

/** 两边内置的限额（HELLO 里本机报的必须等于这个）。 */
export function limitsEqual(a: z.infer<typeof limitsSchema>, b: typeof LIMITS = LIMITS): boolean {
  return (Object.keys(b) as (keyof typeof LIMITS)[]).every((k) => a[k] === b[k]);
}
