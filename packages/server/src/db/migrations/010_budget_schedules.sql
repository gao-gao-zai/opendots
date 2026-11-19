-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 5：花费上限和定时任务（m5-spec 6、7、13.4）。只改表结构：新列、新表由 Projector 按 store/tables.ts 写入；
-- PROJECTION_SCHEMA_VERSION 升到 8，启动时按事件重建读模型，所以这里不回填。字符串常量只能用单引号（DQS=0）。

-- 1. Agent 的轮次记下归属的 Dot、任务单和这一轮的花费（AgentTurn.dotId、workOrderId、spend）。
--    Dot 的日、月花费按 Dot 和开始时间汇总，任务单预算按任务单汇总；索引带上 cost_usd，汇总整个由索引给出（覆盖索引）。
--    cost_source 是 CostSource 的值，只在 payload 的枚举里核对，不加 CHECK（以后加来源不用再重建表）。
ALTER TABLE agent_turns ADD COLUMN dot_id TEXT;
ALTER TABLE agent_turns ADD COLUMN work_order_id TEXT;
ALTER TABLE agent_turns ADD COLUMN cost_usd REAL;
ALTER TABLE agent_turns ADD COLUMN cost_source TEXT;
CREATE INDEX agent_turns_by_dot_started ON agent_turns(dot_id, started_at, cost_usd);
CREATE INDEX agent_turns_by_work_order ON agent_turns(work_order_id, cost_usd);

-- 2. 请求：种类加 schedule_request（Dot 申请定时任务，你批准）。CHECK 改不了，照 003 整表重建，其余不变。
CREATE TABLE requests_m5 (
  request_id TEXT PRIMARY KEY, agent_id TEXT, dot_id TEXT,
  kind   TEXT NOT NULL CHECK (kind IN ('agent_approval','agent_question','dot_question','workspace_request','spawn_approval','command_config_approval','dot_proposal','info_approval','schedule_request')),
  status TEXT NOT NULL CHECK (status IN ('pending','answered','resolved','expired','cancelled')),
  response_capability TEXT NOT NULL CHECK (response_capability IN ('live','message','not_resumable','platform')),
  created_at TEXT NOT NULL, resolved_at TEXT, payload_json TEXT NOT NULL
) STRICT;
INSERT INTO requests_m5 (request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json)
  SELECT request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json FROM requests;
DROP TABLE requests;
ALTER TABLE requests_m5 RENAME TO requests;
CREATE INDEX requests_pending ON requests(status, created_at);

-- 3. 定时任务（ScheduledTask）。看门狗按 (status, next_run_at) 找到点的；Dot 的个数上限按 (dot_id, status) 数。
CREATE TABLE scheduled_tasks (
  schedule_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','paused','ended','deleted')),
  next_run_at TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX scheduled_tasks_due ON scheduled_tasks(status, next_run_at);
CREATE INDEX scheduled_tasks_by_dot ON scheduled_tasks(dot_id, status);
