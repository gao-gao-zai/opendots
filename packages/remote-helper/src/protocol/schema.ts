// SPDX-License-Identifier: GPL-3.0-or-later
// 控制帧的 zod schema（m7-spec 3.6"校验"）：两边对每条 JSON 都校验，server 包引用这里。
// 助手是不可信的一方：本机对它发来的 HELLO、RES、EVT、OPEN、RST 都按这里校验，不合格按协议错误断开。
// 各 op 的参数和结果 schema 由实现那个 op 的块往 OP_SCHEMAS 里加（H2、C2、G1、R1……）；H1 只放协议本身的 cancel。
import { posix } from "node:path";
import { z } from "zod";
import { cloneBranchProblem, cloneUrlProblem } from "./clone.ts";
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
  "fs.realpathBatch",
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
     * 时限（m7-spec 6.6，W1）：从起进程开始算，到点助手自己杀整棵树，本机的计时器丢了也不会跑过头。
     * 本机照旧自己计时（记"超时"靠本机），这里只是兜底。不给就不限。
     */
    deadlineMs: z.number().int().min(1).max(7 * 24 * 3600_000).optional(),
    /**
     * 要从服务器登录环境继承的变量（3.5、8.2、9.1）：本机只给名字和前缀，值由助手从内存里的登录环境（`$SHELL -lc 'env -0'`）填。
     * `env` 里已经有的不覆盖；NO_PROXY、no_proxy 并上回环地址。null 或不给是不继承。
     */
    inherit: inheritEnvSchema.nullable().optional(),
    /**
     * 起的是 claude-runner（m7-spec 3.5、8.2，A2）：助手起之前核对 `args[0]` 是 `<根>/bin/<助手版本>/claude-runner.mjs`、
     * 文件的 sha256 等于 HELLO 里的 `claudeRunnerHash`，对不上回 `runner_mismatch`，不起。
     */
    claudeRunner: z.literal(true).optional(),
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

// ---- 在服务器上 clone（第 10 节，L1） ----

/**
 * `project.clone`：助手 clone 到目标的同级临时目录 `<目标>.opendots-clone-<随机数>`，成功后改名成目标（10.3）。
 * - clone 的进程照 4.2 记运行记录（kind 是 clone，scratch 是临时目录），记录编号就是 cloneId；这个进程归助手自己管，
 *   不经 proc.*，也不进 HELLO 的清理结果（本机库里没有它的进程记录）。
 * - 进度经事件 `clone.progress` 发回；失败、取消、断线都只删临时目录，目标路径不动。
 * - git 由助手按 HELLO 里机器设置的 git 路径（没填就按 PATH）找；代理照 9.1 用机器设置的或服务器环境里的。
 */
export const projectCloneParamsSchema = z
  .object({
    cloneId: processIdSchema,
    url: z
      .string()
      .min(1)
      .max(2048)
      .superRefine((u, ctx) => {
        const problem = cloneUrlProblem(u);
        if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
      }),
    targetPath: posixPathSchema.refine((p) => p !== "/", "目标目录不能是 /"),
    branch: z
      .string()
      .max(255)
      .superRefine((b, ctx) => {
        const problem = cloneBranchProblem(b);
        if (problem !== null) ctx.addIssue({ code: "custom", message: problem });
      })
      .nullable(),
  })
  .strict();
export type ProjectCloneParams = z.infer<typeof projectCloneParamsSchema>;

export const projectCloneResultSchema = z
  .object({
    /** 改名后目标目录的 realpath。 */
    rootPath: posixPathSchema,
    /** `.git/HEAD` 指的分支；HEAD 不指分支（或者分支名不合格）时为 null。 */
    defaultBranch: z
      .string()
      .max(255)
      .refine((b) => cloneBranchProblem(b) === null, "分支名不合格")
      .nullable(),
  })
  .strict();
export type ProjectCloneResult = z.infer<typeof projectCloneResultSchema>;

/** 事件 `clone.progress`：git `--progress` 的阶段（"Receiving objects" 之类，冒号前那段）和百分比。 */
export const cloneProgressEvtSchema = z
  .object({
    event: z.literal("clone.progress"),
    cloneId: processIdSchema,
    phase: noCtl(100),
    percent: z.number().int().min(0).max(100).nullable(),
  })
  .strict();
export type CloneProgressEvt = z.infer<typeof cloneProgressEvtSchema>;

/** clone 的错误码（RES 的 error.code）。 */
export const CLONE_ERROR = {
  /** 目标路径不合格（在助手自己的目录里、父目录不是目录）。 */
  badTarget: "bad_target",
  /** 父目录不存在。 */
  parentMissing: "parent_missing",
  /** 目标已经存在、又不是空目录。 */
  targetExists: "target_exists",
  /** 服务器上找不到 git。 */
  gitNotFound: "git_not_found",
  /** git clone 退出码非 0。 */
  cloneFailed: "clone_failed",
  /** clone 好了，改名成目标没成（目标在这期间被别人建了）。 */
  renameFailed: "rename_failed",
} as const;

// ---- 平台 git 和文件操作（G1：6.1、3.3、3.6） ----

/** `git.run` 的 stdout 上限（3.6）。 */
export const GIT_RUN_MAX_STDOUT = 8 * 1024 * 1024;
/** stderr 只留这么多（多的丢掉，`stderrTruncated` 为真）。 */
export const GIT_RUN_MAX_STDERR = 1024 * 1024;
/** 写进 git 标准输入的内容（提交信息、pathspec 列表）放在参数里，控制 JSON 有 1 MiB 的上限。 */
export const GIT_RUN_MAX_INPUT = 512 * 1024;
/** `fs.list` 最多列多少个（3.6）。 */
export const FS_LIST_MAX = 1000;
/** `fs.statBatch` 一批最多多少个。 */
export const FS_STAT_BATCH_MAX = 4096;
/** `fs.writeManaged` 最多写多少。 */
export const FS_WRITE_MAX = 512 * 1024;

/** 文件操作和 git.run 的错误码（RES 的 error.code）。 */
export const FS_ERROR = {
  notFound: "not_found",
  /** 写操作只许在 `clients/<实例编号>/` 下面（3.6）。 */
  outsideInstance: "outside_instance",
  /** 实例目录里助手自己用的（运行记录、锁、instance.json、node 链接）。 */
  reserved: "reserved_path",
  /** 路径上有符号链接，或者该是目录的不是目录。 */
  notDirectory: "not_directory",
  /** git.run 只能跑探测到的 git（3.6）。 */
  badBinary: "bad_binary",
  outputTooLarge: "output_too_large",
  spawnFailed: "spawn_failed",
  closing: "closing",
} as const;

/** 两个都是本机开的奇数通道：助手写，读完发 END；本机不往里写。 */
const outChannelsSchema = z
  .object({ stdout: procChannelIdSchema, stderr: procChannelIdSchema })
  .strict()
  .refine((s) => s.stdout !== s.stderr, "两个通道编号不能一样");

/**
 * `git.run`：在平台容器里跑一条平台 git（6.1、6.3）。不经 shell，不登记运行记录（和本机的 runPlatform 一样）。
 * - `binary` 是探测到的 git（规范化的绝对路径、文件名是 git、realpath 后不变）；机器设置里填了路径的，必须是那个。
 * - stdout、stderr 经两个通道流回本机；RES 在进程树确认结束以后才回，但 RES 是控制帧、排在数据前面：本机要等 RES 加两个通道都收完。
 * - `timeoutMs`：到点助手自己杀（结果里 timedOut 为真）。stdout 超过 `maxStdout`：杀掉、回 `output_too_large`。
 * - `lockEvidence`：写索引的命令。助手开始前记下 index.lock 的样子，被杀（超时、取消）后记下它留下的锁（6.3，D-174），
 *   给以后的 `ws.unlockIndex` 判断；本机不记服务器上的锁。
 */
export const gitRunParamsSchema = z
  .object({
    binary: posixPathSchema,
    args: z.array(noNul(256 * 1024)).max(4096),
    cwd: posixPathSchema,
    env: z.record(envNameSchema, noNul(128 * 1024)).refine((e) => Object.keys(e).length <= 4096, "环境变量太多"),
    input: z.string().max(GIT_RUN_MAX_INPUT).nullable(),
    timeoutMs: z.number().int().min(1).max(24 * 3_600_000),
    maxStdout: z.number().int().min(1).max(GIT_RUN_MAX_STDOUT),
    lockEvidence: z.boolean(),
    stdio: outChannelsSchema,
  })
  .strict();
export type GitRunParams = z.infer<typeof gitRunParamsSchema>;

export const gitRunResultSchema = z
  .object({
    /** 退出码；被信号结束（包括超时）时为 null。 */
    code: z.number().int().nullable(),
    signal: z.string().max(32).nullable(),
    timedOut: z.boolean(),
    stdoutBytes: z.number().int().min(0).max(GIT_RUN_MAX_STDOUT),
    stderrTruncated: z.boolean(),
  })
  .strict();
export type GitRunResult = z.infer<typeof gitRunResultSchema>;

export const FS_TYPES = ["file", "dir", "symlink", "other"] as const;

const fsStatSchema = z
  .object({
    type: z.enum(FS_TYPES),
    size: z.number().int().min(0),
    // dev、ino 在有的文件系统上超过 2^53（只用来比较是不是同一个文件），不要求是安全整数
    dev: z.number().min(0),
    ino: z.number().min(0),
    mtimeMs: z.number(),
    nlink: z.number().int().min(0),
  })
  .strict();
export type FsStat = z.infer<typeof fsStatSchema>;

const pathParams = z.object({ path: posixPathSchema }).strict();

/** 一层目录里的名字：不含 `/`、NUL、换行，不是 `.`、`..`。 */
const entryNameSchema = z
  .string()
  .min(1)
  .max(255 * 4)
  .refine((s) => !/[/\0\r\n]/.test(s) && s !== "." && s !== "..", "名字不合格");

export const fsStatBatchParamsSchema = z.object({ paths: z.array(posixPathSchema).max(FS_STAT_BATCH_MAX), follow: z.boolean() }).strict();
export const fsStatBatchResultSchema = z.object({ stats: z.array(fsStatSchema.nullable()).max(FS_STAT_BATCH_MAX) }).strict();
export const fsRealpathResultSchema = z.object({ path: posixPathSchema }).strict();
/**
 * `fs.realpathBatch`（m7-spec 8.4）：一批路径的真实路径，一批一次往返。拒绝读取清单里是符号链接（或者路径上有符号链接）的条目
 * 要换成真实路径，bubblewrap 挂不上符号链接。不存在、读不了、结果不规范的为 null。
 */
export const fsRealpathBatchParamsSchema = z.object({ paths: z.array(posixPathSchema).max(FS_STAT_BATCH_MAX) }).strict();
export const fsRealpathBatchResultSchema = z.object({ paths: z.array(posixPathSchema.nullable()).max(FS_STAT_BATCH_MAX) }).strict();
/**
 * `fs.list` 的参数。prefix（m7-spec 8.4）：只列名字以它开头的，在截到 FS_LIST_MAX 之前筛（/tmp 常有上万个条目，找 `ssh-*`
 * 时不筛就只看得到前 1000 个）。助手和本机是同一份构建（助手按内容的 sha256 上传、启动），加参数不用改 PROTOCOL_VERSION。
 */
export const fsListParamsSchema = z.object({ path: posixPathSchema, prefix: entryNameSchema.optional() }).strict();
export type FsListParams = z.infer<typeof fsListParamsSchema>;
export const fsListResultSchema = z
  .object({
    entries: z.array(z.object({ name: entryNameSchema, type: z.enum(FS_TYPES) }).strict()).max(FS_LIST_MAX),
    /** 超过 1000 个（给了 prefix 时是筛完以后），只给了前 1000 个（按名字排）。 */
    truncated: z.boolean(),
  })
  .strict();
export type FsListResult = z.infer<typeof fsListResultSchema>;
export const fsWriteManagedParamsSchema = z.object({ path: posixPathSchema, data: z.string().max(FS_WRITE_MAX) }).strict();
const emptyResult = z.object({}).strict();

// ---- Dot 读服务器上的文件（D1：m7-spec 第 7 节、3.6） ----

/** `ws.read` 的操作（和本机 workspace_read 的 op 一样）。 */
export const WS_READ_OPS = ["tree", "files", "branches", "log", "diffstat", "doc_toc", "doc_section"] as const;
/** 读的错误码（和本机 S/workspace/read.ts 的 ReadErrorCode 一样）。 */
export const WS_READ_ERROR_CODES = ["bad_request", "invalid_path", "not_found", "not_doc", "too_large", "git"] as const;
/**
 * 一次回复里文字的上限（7.2"一次回复 ≤ 1 MiB；超了截断，标截断了"）：按 JSON 转义以后的 UTF-8 字节数算，
 * 给 RES 的其余字段留 16 KiB，整条控制 JSON 不超过 1 MiB。
 */
export const WS_READ_MAX_TEXT_JSON_BYTES = LIMITS.maxControlJson - 16 * 1024;

/** 文档规则（项目的 docRules，glob）：本机给，助手按它先判一遍是不是文档，本机回来再判一遍（7.3）。 */
const docRulesSchema = z.array(noNul(1024).min(1)).max(1000);

const wsTarget = {
  /** 探测到的 git（和 git.run 一样只认它，3.6）。 */
  git: posixPathSchema,
  /** 工作区目录（服务器上的绝对路径，助手 realpath 后核对路径在它里面，7.2）。 */
  workspacePath: posixPathSchema,
  docRules: docRulesSchema,
};

export const wsReadParamsSchema = z
  .object({
    ...wsTarget,
    params: z
      .object({
        op: z.enum(WS_READ_OPS),
        path: noNul(4096).optional(),
        section: noCtl(64).optional(),
        from: noCtl(1024).optional(),
        to: noCtl(1024).optional(),
        limit: z.number().int().min(1).max(10_000).optional(),
      })
      .strict(),
  })
  .strict();
export type WsReadParams = z.infer<typeof wsReadParamsSchema>;

/** `ws.docDiff`：这个 Agent 的起点提交到现在的文档 diff，一次一页，offset 按码点数（7.3）。 */
export const wsDocDiffParamsSchema = z
  .object({
    ...wsTarget,
    startCommit: noCtl(256).min(1),
    path: noNul(4096).min(1),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type WsDocDiffParams = z.infer<typeof wsDocDiffParamsSchema>;

/** `ws.read`、`ws.docDiff` 的结果：读成了，或者读的错误（不是协议错误，原样给 Dot 看）。 */
export const wsReadResultSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("ok"),
      text: z.string().max(WS_READ_MAX_TEXT_JSON_BYTES),
      truncated: z.boolean(),
      /** doc_diff 还有后续时下一页的偏移（码点）。 */
      nextOffset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
      /** 读文档的操作（doc_toc、doc_section、doc_diff）：解析后（跟随符号链接以后）的相对路径，本机按它再判一遍文档规则；别的操作为 null。 */
      docPath: noNul(4096).nullable(),
    })
    .strict(),
  z.object({ kind: z.literal("error"), code: z.enum(WS_READ_ERROR_CODES), message: z.string().max(4096) }).strict(),
]);
export type WsReadResult = z.infer<typeof wsReadResultSchema>;

/** `ws.probeProject`（2.4、3.6）：登记项目前看服务器上的目录。 */
export const wsProbeProjectParamsSchema = z.object({ git: posixPathSchema, path: posixPathSchema }).strict();
export const wsProbeProjectResultSchema = z
  .object({
    /** realpath 以后的路径；不存在为 null。 */
    realPath: posixPathSchema.nullable(),
    isDir: z.boolean(),
    /** 是 git 仓库，而且仓库的顶层就是这个目录（不是哪个仓库里的子目录）。 */
    isGitRepo: z.boolean(),
    /** 当前签出的分支；不是仓库、HEAD 分离时为 null。 */
    defaultBranch: noCtl(256).nullable(),
    /** `git version` 的输出（第 20 节第 5 题：低于 2.38 不让登记）；读不到为 null。 */
    gitVersion: noCtl(200).nullable(),
  })
  .strict();
export type WsProbeProjectResult = z.infer<typeof wsProbeProjectResultSchema>;
// ---- worktree（G2：6.2、6.3、6.4） ----

/** ws.* 的错误码。 */
export const WS_ERROR = {
  /** worktree 不在 `clients/<实例编号>/worktrees/` 下面（6.2）。 */
  outsideWorktrees: "outside_worktrees",
  /** 要删的目录证明不了是这个项目的 worktree（6.2）。 */
  notProjectWorktree: "not_project_worktree",
  /** 复制的目标经过符号链接跳出了 worktree。 */
  escapes: "escapes_worktree",
} as const;

/** 助手自己跑平台 git 时要的两样：探测到的 git（照 git.run 的规则核对）和服务器的环境（探测到的事实，3.5）。 */
const gitUseSchema = {
  binary: posixPathSchema,
  env: z.record(envNameSchema, noNul(128 * 1024)).refine((e) => Object.keys(e).length <= 64, "环境变量太多"),
};

const relListSchema = z.array(noNul(4096)).max(20_000);

/**
 * `ws.copyIgnored`（6.2）：在服务器上把项目里声明的、被 git 忽略的文件复制进 worktree（复用 S/workspace/copy.ts）。
 * worktree 必须在 `clients/<实例编号>/worktrees/` 下面；复制的目标不许经过符号链接跳出 worktree。
 */
export const wsCopyIgnoredParamsSchema = z
  .object({ ...gitUseSchema, projectRoot: posixPathSchema, worktreePath: posixPathSchema, patterns: z.array(noNul(4096)).max(1000) })
  .strict();
export const wsCopyIgnoredResultSchema = z.object({ copied: relListSchema, missing: relListSchema, skipped: relListSchema }).strict();

/**
 * `ws.removeWorktreeDir`（6.2）：删 `clients/<实例编号>/worktrees/` 下面的一个目录，并且得证明它确实是这个项目的 worktree：
 * `git worktree list` 里有它，或者它的 `.git` 文件指回这个项目的 `worktrees/`，或者它是空目录（`git worktree add` 中途断了）。
 * 目录不在不算错（`removed` 为假）。
 */
export const wsRemoveWorktreeDirParamsSchema = z.object({ ...gitUseSchema, projectRoot: posixPathSchema, path: posixPathSchema }).strict();
export const wsRemoveWorktreeDirResultSchema = z.object({ removed: z.boolean() }).strict();

/**
 * `ws.unlockIndex`（6.3、6.4，D-174）：按服务器上的证据清一个工作目录的 index.lock，时间一律用服务器的时钟。
 * - `owned`：运行中、重放检查点或快进之前。锁是这个助手跑的写索引的 git 被杀后留下的那个、这个目录里也没有别的平台 git 在跑，才删。
 * - `stale`：重连、4.4 的清理确认之后（本机已经核对过这个工作区没有没确认结束的进程、上次连接时平台在这里干过活）。
 *   只许 `clients/<实例编号>/worktrees/` 下面的；这次助手起来时确认了上一个助手的平台 git 都已结束（进程组方式确认不了，一个都不删）、
 *   锁文件早于这次助手起来、这个目录里也没有平台 git 在跑，才删。
 */
export const WS_UNLOCK_MODES = ["owned", "stale"] as const;
export const wsUnlockIndexParamsSchema = z.object({ path: posixPathSchema, mode: z.enum(WS_UNLOCK_MODES) }).strict();
export const wsUnlockIndexResultSchema = z
  .object({
    /** 找到的锁文件（最多一个）。 */
    found: z.array(posixPathSchema).max(1),
    removed: z.array(posixPathSchema).max(1),
    /** 找到了、没删的原因。 */
    kept: z.string().max(1024).nullable(),
  })
  .strict();
export type WsUnlockIndexResult = z.infer<typeof wsUnlockIndexResultSchema>;

// ---- 沙箱探测（W1：8.3） ----

/** sandbox.probe 的错误码。 */
export const SANDBOX_ERROR = {
  /** 探测要用的程序不是可执行的普通文件。 */
  badProgram: "bad_program",
} as const;

/**
 * `sandbox.probe`（m7-spec 8.3，照 D-165）：在 `clients/<实例编号>/tmp/` 下建一个临时 git 仓库，用服务器上的 codex 跑
 * `codex sandbox -P opendots_check_<随机>`（和项目检查同一份权限配置），确认能写工作区、写不了 `.git`、读不到拒绝读取清单里的诱饵文件、
 * 断网时连不上助手自己开的本机端口；跑完在磁盘、端口上再核对一遍。诱饵文件由助手自己建、自己加进清单。
 * 命令在平台容器里跑（命令是平台写的，不是不可信的），到 timeoutMs 杀整棵树。
 */
export const sandboxProbeParamsSchema = z
  .object({
    /** 服务器上的 codex、node、git（探测到的或者机器设置里填的，绝对路径）。 */
    codex: posixPathSchema,
    node: posixPathSchema,
    git: posixPathSchema,
    /** 起 codex 的环境（服务器的事实里挑的那几个，加 CODEX_HOME）。 */
    env: z.record(envNameSchema, noNul(128 * 1024)).refine((e) => Object.keys(e).length <= 64, "环境变量太多"),
    /** 和项目检查、Agent 用的同一份拒绝读取清单（8.4）。 */
    denyRead: z.array(posixPathSchema).max(1000),
    timeoutMs: z.number().int().min(1000).max(300_000),
  })
  .strict();
export type SandboxProbeParams = z.infer<typeof sandboxProbeParamsSchema>;
export const sandboxProbeResultSchema = z
  .object({
    ok: z.boolean(),
    /** 没通过的原因；通过时为 null。 */
    message: z.string().max(2000).nullable(),
  })
  .strict()
  .refine((r) => r.ok === (r.message === null), "通过时 message 为 null，没通过时要有原因");
export type SandboxProbeResult = z.infer<typeof sandboxProbeResultSchema>;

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

// ---- 服务器自己用 npm 装 Claude Agent SDK（m7-spec 8.2，A2） ----

/** SDK 的版本：只认 x.y.z（和本机 findClaudeSdk 认的目录名一样）。 */
export const sdkVersionSchema = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/, "SDK 的版本应是 x.y.z");

/** 要装的包：`<名字>@<x.y.z>`，名字照 npm 的规则（可带 @scope/），不能以 - 开头（免得被 npm 当成选项）。 */
export const npmPackageSpecSchema = z
  .string()
  .max(214)
  .regex(/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@\d{1,6}\.\d{1,6}\.\d{1,6}$/, "包应写成 名字@x.y.z");

/**
 * `claude.installSdk`：用服务器上的 npm 装 SDK 和它的三个对等依赖到 `<根>/claude-sdk/<版本>/`（8.2）。
 * - 同一个版本一次只装一份（锁文件 `<根>/claude-sdk/.install-<版本>.lock`，多个实例共用这个目录）；
 * - 先装进同一级的暂存目录 `.staging-<版本>-<随机数>`，照本机 findClaudeSdk 的规则核对入口文件和 package.json 的版本，
 *   对了才换到正式位置；装失败、断线都不会留下一份看着能用的 SDK；
 * - npm 的进程照 4.2 记运行记录（kind 是 platform，归助手自己管），断线时由收尾杀掉；
 * - 环境：本机拼的 `env`（服务器的 PATH、HOME 等，机器设置里的代理），加上 `inherit` 让助手从登录环境填的（9.1 的代理变量）；
 * - 进度（npm 的输出行）经事件 `claude.installSdk.progress` 发回。
 */
export const claudeInstallSdkParamsSchema = z
  .object({
    installId: processIdSchema,
    version: sdkVersionSchema,
    packages: z.array(npmPackageSpecSchema).min(1).max(16),
    /** 服务器上的 claude 够新时加 `--omit=optional`，不装 SDK 自带的 claude。 */
    omitOptional: z.boolean(),
    /** 服务器上的 npm（探测到的，绝对路径）。 */
    npm: posixPathSchema,
    env: z.record(envNameSchema, noNul(128 * 1024)).refine((e) => Object.keys(e).length <= 4096, "环境变量太多"),
    inherit: inheritEnvSchema.nullable(),
  })
  .strict();
export type ClaudeInstallSdkParams = z.infer<typeof claudeInstallSdkParamsSchema>;

export const claudeInstallSdkResultSchema = z
  .object({
    /** 正式位置（realpath 过）。 */
    dir: posixPathSchema,
    /** 装上的 SDK 的 package.json 里的版本。 */
    version: sdkVersionSchema,
    /** SDK 的入口文件 `<dir>/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`。 */
    entry: posixPathSchema,
    /** SDK 自带的 claude 装上了没有（`--omit=optional` 时一定没有）。 */
    bundledClaude: z.boolean(),
  })
  .strict();
export type ClaudeInstallSdkResult = z.infer<typeof claudeInstallSdkResultSchema>;

/** 事件 `claude.installSdk.progress`：npm 输出的一行（助手只截长度，本机显示前再打码）。 */
export const claudeInstallSdkProgressEvtSchema = z
  .object({
    event: z.literal("claude.installSdk.progress"),
    installId: processIdSchema,
    line: noCtl(500),
  })
  .strict();
export type ClaudeInstallSdkProgressEvt = z.infer<typeof claudeInstallSdkProgressEvtSchema>;

/** 装 SDK 的错误码。 */
export const CLAUDE_SDK_ERROR = {
  /** 这个版本正在装（别的实例或这个实例）。 */
  busy: "sdk_install_busy",
  /** npm 退出码不是 0。 */
  npmFailed: "npm_failed",
  /** npm 说装好了，入口文件或版本对不上。 */
  verifyFailed: "sdk_verify_failed",
  /** 换不到正式位置。 */
  moveFailed: "sdk_move_failed",
  /** 服务器上找不到 npm。 */
  npmNotFound: "npm_not_found",
} as const;

/** `proc.spawn` 带 `claudeRunner` 时 runner 对不上的错误码（3.5）。 */
export const RUNNER_MISMATCH = "runner_mismatch";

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
  "project.clone": { params: projectCloneParamsSchema, result: projectCloneResultSchema },
  "git.run": { params: gitRunParamsSchema, result: gitRunResultSchema },
  "fs.statBatch": { params: fsStatBatchParamsSchema, result: fsStatBatchResultSchema },
  "fs.realpath": { params: pathParams, result: fsRealpathResultSchema },
  "fs.realpathBatch": { params: fsRealpathBatchParamsSchema, result: fsRealpathBatchResultSchema },
  "fs.list": { params: fsListParamsSchema, result: fsListResultSchema },
  "fs.mkdirp": { params: pathParams, result: emptyResult },
  "fs.removeManaged": { params: pathParams, result: emptyResult },
  "fs.writeManaged": { params: fsWriteManagedParamsSchema, result: emptyResult },
  "ws.read": { params: wsReadParamsSchema, result: wsReadResultSchema },
  "ws.docDiff": { params: wsDocDiffParamsSchema, result: wsReadResultSchema },
  "ws.probeProject": { params: wsProbeProjectParamsSchema, result: wsProbeProjectResultSchema },
  "ws.copyIgnored": { params: wsCopyIgnoredParamsSchema, result: wsCopyIgnoredResultSchema },
  "ws.removeWorktreeDir": { params: wsRemoveWorktreeDirParamsSchema, result: wsRemoveWorktreeDirResultSchema },
  "ws.unlockIndex": { params: wsUnlockIndexParamsSchema, result: wsUnlockIndexResultSchema },
  "sandbox.probe": { params: sandboxProbeParamsSchema, result: sandboxProbeResultSchema },
  "hostEnv.prepare": { params: hostEnvParamsSchema, result: hostEnvPathsSchema },
  "hostEnv.validate": { params: hostEnvParamsSchema, result: hostEnvPathsSchema },
  "hostEnv.clean": { params: hostEnvParamsSchema, result: z.object({}).strict() },
  "hostEnv.view": { params: hostEnvParamsSchema, result: hostEnvViewResultSchema },
  "claude.installSdk": { params: claudeInstallSdkParamsSchema, result: claudeInstallSdkResultSchema },
};

/** 两边内置的限额（HELLO 里本机报的必须等于这个）。 */
export function limitsEqual(a: z.infer<typeof limitsSchema>, b: typeof LIMITS = LIMITS): boolean {
  return (Object.keys(b) as (keyof typeof LIMITS)[]).every((k) => a[k] === b[k]);
}
