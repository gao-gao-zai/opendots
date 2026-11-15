-- SPDX-License-Identifier: GPL-3.0-or-later
-- 检查命令的运行时机（m1-spec 6.4）：已有的命令快照补上 runOn。
-- 检查命令用默认值（交回汇报后跑、只读 Agent 不跑、合并前跑），初始化命令没有运行时机，记为 null。
-- 只改读模型；事件里的旧快照不动（D-129），重放时由 projectionOf 补上同样的值。
UPDATE command_configs
SET payload_json = json_set(
  payload_json,
  '$.runOn',
  json_object('afterReport', json('true'), 'readOnlyAgents', json('false'), 'beforeMerge', json('true'))
)
WHERE kind = 'check' AND json_type(payload_json, '$.runOn') IS NULL;

UPDATE command_configs
SET payload_json = json_set(payload_json, '$.runOn', json('null'))
WHERE kind = 'init' AND json_type(payload_json, '$.runOn') IS NULL;
