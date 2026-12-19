// SPDX-License-Identifier: GPL-3.0-or-later
// 存绝对路径的字段（m5-spec 13.4）：zod 结构上打 `.meta({ kind: "abs_path" })`，数组、记录里的元素同样打。
// 搬数据目录时（data_dir.moved）投影按"要改"名单改写读模型里的这些字段（server/src/store/path-rewrite.ts），"不改"名单原样留着。
// 完整性测试（contracts/test/m5-abs-path.test.ts）遍历所有实体和设置的 zod 结构：打了标记的字段必须在两份名单之一里，
// 名单里的也必须打了标记；名字像路径、却没打标记也不在 NOT_ABS_PATH 里的，测试失败。新加字段时照这个规矩。
import { z } from "zod";

export const ABS_PATH_META = { kind: "abs_path" } as const;

/** 一个存绝对路径的字符串。 */
export function absPath() {
  return z.string().meta(ABS_PATH_META);
}

/** 服务器上路径的最大长度（m7-spec 3.5 的事实校验表）。 */
export const POSIX_ABS_PATH_MAX = 4096;

/**
 * 一条服务器上的 posix 绝对路径是不是规范的（m7-spec 3.5、12.1）：以 / 开头，等于 `path.posix.normalize` 的结果
 * （没有空段、没有 `.` 段、不带尾斜杠，根目录 `/` 本身除外），没有 `..` 段，不含 NUL 和换行（\n、\r），长度不超过 4096。
 * 不用 node:path：contracts 也给网页用。返回不合格的原因，合格返回 null。
 */
export function posixAbsPathProblem(value: string): string | null {
  if (value.length === 0) return "路径是空的";
  if (value.length > POSIX_ABS_PATH_MAX) return `路径超过 ${POSIX_ABS_PATH_MAX} 个字符`;
  if (/[\0\n\r]/.test(value)) return "路径里有 NUL 或换行";
  if (!value.startsWith("/")) return "不是绝对路径（要以 / 开头）";
  if (value === "/") return null;
  if (value.endsWith("/")) return "路径不能带尾斜杠";
  for (const seg of value.slice(1).split("/")) {
    if (seg === "") return "路径里有连续的 /";
    if (seg === ".") return "路径里有 . 段";
    if (seg === "..") return "路径里有 .. 段";
  }
  return null;
}

/**
 * 一个存服务器上绝对路径的字符串（m7-spec 12.1）：照 posixAbsPathProblem 校验，同样打 abs_path 标记。
 * 服务器上的路径搬数据目录时一律不改写，新加的字段放进 ABS_PATH_KEEP。
 */
export function posixAbsPath() {
  return z
    .string()
    .superRefine((value, ctx) => {
      const problem = posixAbsPathProblem(value);
      if (problem) ctx.addIssue({ code: "custom", message: `服务器上的路径不合格：${problem}` });
    })
    .meta(ABS_PATH_META);
}

/** 这个 zod 结构本身打了 abs_path 标记（不看外面包的 nullable、default）。 */
export function isAbsPathSchema(s: z.ZodType): boolean {
  return (s.meta() as { kind?: unknown } | undefined)?.kind === ABS_PATH_META.kind;
}

/*
 * 字段的写法：`实体名.字段.子字段`；数组元素加 `[]`，记录的值加 `{}`。设置以 `Settings.` 开头。
 */

/** 搬数据目录时要改写的字段（m5-spec 13.4）：值等于旧目录、或以旧目录加路径分隔符开头的才换。 */
export const ABS_PATH_REWRITE: readonly string[] = [
  "Workspace.path",
  "Agent.stateDir",
  "Item.outputFile",
  "AgentTurn.reportFile",
  "CheckRun.results[].outputFile",
  "Merge.checkedOutAt",
  "InfoTask.scope.roots[]",
  "AgentRuntime.claude.configDir",
  "AgentRuntime.claude.executable",
  "AgentRuntime.antigravity.executable",
  "AgentRuntime.antigravity.configDir",
  "AgentRuntime.launch.command",
  "AgentRuntime.launch.args[]",
  "AgentRuntime.launch.env{}",
  "AgentRuntime.launch.levels{}.args[]",
  "AgentRuntime.launch.levels{}.env{}",
  "Settings.codex.codexHome",
  "Settings.codex.binary",
];

/** 存绝对路径、但搬数据目录时不改的字段（m5-spec 13.4"不改的"）。 */
export const ABS_PATH_KEEP: readonly string[] = [
  /** 你的项目目录，不在数据目录里。 */
  "Project.rootPath",
  /** 历史记录：命令当时在哪里跑的。 */
  "Item.cwd",
  /** 你允许本地读取的目录，不在数据目录里。 */
  "Settings.info.allowedDirs[]",
  /** 数据目录自己的记录（data_dir.updated 写），不经路径改写。 */
  "DataDirState.path",
  "DataDirState.previous[].path",
  /** 本机的 ssh 程序（m7-spec 14.1）：你装的 OpenSSH，不在数据目录里。 */
  "Settings.remote.sshProgram",
  // ---- 里程碑 7（m7-spec 12.1）：服务器上的路径，不在本机的数据目录里，一律不改。 ----
  "Machine.settings.paths.node",
  "Machine.settings.paths.git",
  "Machine.settings.paths.codex",
  "Machine.settings.paths.claude",
  "Machine.facts.home",
  "Machine.facts.shell",
  "Machine.facts.env.HOME",
  "Machine.facts.programs.node.path",
  "Machine.facts.programs.git.path",
  "Machine.facts.programs.codex.path",
  "Machine.facts.programs.claude.path",
  "Machine.facts.programs.bwrap.path",
  "Machine.facts.programs.npm.path",
  "Machine.facts.codexHome",
  "Machine.facts.claudeSdk.dir",
  "AgentRuntime.remote.executable",
  "AgentRuntime.remote.configDir",
];

/** 名字像路径、但存的不是绝对路径的字段（相对路径、glob、git 引用），完整性测试的名字提醒放过它们。 */
export const NOT_ABS_PATH: readonly string[] = [
  /** `<数据目录>/info/<id>/log.jsonl` 的相对路径。 */
  "InfoTask.logFile",
  /** 相对工作区的路径或 glob。 */
  "InfoTask.scope.paths[]",
  "Project.copyIgnoredFiles[]",
  "Item.files[].path",
  "WorkOrder.refs.paths[]",
  "DotMail.refs.paths[]",
  /** 合并冲突的文件，相对项目根目录。 */
  "Merge.conflictFiles[]",
  /** 代理多放行的接口路径（/v1/files）。 */
  "AgentRuntime.modelApi.extraPaths[]",
  /** 服务器的 PATH 变量：冒号分隔的一串目录，不是一条路径（m7-spec 3.5，每一段另按 posixAbsPath 核对）。 */
  "Machine.facts.env.PATH",
];
