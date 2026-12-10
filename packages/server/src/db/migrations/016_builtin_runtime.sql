-- SPDX-License-Identifier: GPL-3.0-or-later
-- 内置轻量助手（D-356～D-363）：agent_runtimes.kind 加 builtin，新增 builtin_json 列。
-- SQLite 不能 ALTER TABLE 改 CHECK，照 015_machines.sql 重建表；只用单引号（DQS=0）。
CREATE TABLE agent_runtimes_new (
  runtime_id TEXT PRIMARY KEY,
  kind   TEXT NOT NULL CHECK (kind IN ('codex','claude','acp','builtin')),
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('builtin','registry','local','machine')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  account_id TEXT NOT NULL,
  default_model TEXT,
  launch_json TEXT,
  model_api_json TEXT,
  claude_json TEXT,
  builtin_json TEXT,
  state  TEXT NOT NULL CHECK (state IN ('ready','not_installed','needs_auth','error','unknown')),
  status_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  machine_id TEXT NOT NULL DEFAULT ''
) STRICT;
INSERT INTO agent_runtimes_new (runtime_id, kind, name, source, enabled, account_id, default_model, launch_json, model_api_json, claude_json, builtin_json, state, status_json, created_at, updated_at, payload_json, machine_id)
  SELECT runtime_id, kind, name, source, enabled, account_id, default_model, launch_json, model_api_json, claude_json, NULL, state, status_json, created_at, updated_at, payload_json, machine_id FROM agent_runtimes;
DROP TABLE agent_runtimes;
ALTER TABLE agent_runtimes_new RENAME TO agent_runtimes;
CREATE UNIQUE INDEX agent_runtimes_by_name ON agent_runtimes(name);
CREATE INDEX agent_runtimes_by_machine ON agent_runtimes(machine_id);

-- SPDX-License-Identifier: GPL-3.0-or-later
-- 新审批种类沿用请求状态机，保留已有请求与索引。
CREATE TABLE requests_builtin (
  request_id TEXT PRIMARY KEY, agent_id TEXT, dot_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('workflow_approval', 'agent_approval', 'agent_question', 'dot_question', 'workspace_request', 'spawn_approval', 'command_config_approval', 'dot_proposal', 'builtin_suggestion', 'info_approval', 'schedule_request')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'resolved', 'expired', 'cancelled')),
  response_capability TEXT NOT NULL CHECK (response_capability IN ('live', 'message', 'not_resumable', 'platform')),
  created_at TEXT NOT NULL, resolved_at TEXT, payload_json TEXT NOT NULL
) STRICT;
INSERT INTO requests_builtin (request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json)
  SELECT request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json FROM requests;
DROP TABLE requests;
ALTER TABLE requests_builtin RENAME TO requests;
CREATE INDEX requests_pending ON requests(status, created_at);
