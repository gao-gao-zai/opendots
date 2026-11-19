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
];
