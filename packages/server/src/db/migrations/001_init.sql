-- SPDX-License-Identifier: GPL-3.0-or-later
-- 初始表结构（m1-spec 5.7）。所有表都用 STRICT；状态和种类的 CHECK 取值和 contracts/enums.ts 一致（schema.test.ts 核对）。
-- 注意：node:sqlite 编译时 DQS=0，字符串常量只能用单引号。

-- 事件
CREATE TABLE events (
  sequence       INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id       TEXT NOT NULL UNIQUE,     -- evt_ + UUIDv7
  stream_kind    TEXT NOT NULL,            -- 'dot' | 'agent' | 'project' | 'system'
  stream_id      TEXT NOT NULL,
  stream_version INTEGER NOT NULL,
  event_type     TEXT NOT NULL,
  command_id     TEXT,
  occurred_at    TEXT NOT NULL,
  payload_json   TEXT NOT NULL,
  UNIQUE (stream_kind, stream_id, stream_version)
) STRICT;
CREATE INDEX events_by_stream ON events(stream_kind, stream_id, sequence);
CREATE INDEX events_by_command ON events(command_id);
CREATE INDEX events_by_type ON events(event_type, sequence);

-- 命令回执（去重）。一条命令可能涉及多个流，所以不记流
CREATE TABLE command_receipts (
  command_id      TEXT PRIMARY KEY,
  command_type    TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('accepted','rejected')),
  result_sequence INTEGER,              -- 这条命令最后一个事件的序号；被拒绝的命令没有事件，为空
  result_json     TEXT,                 -- 返回给调用方的结果，比如 agentId
  error           TEXT,
  accepted_at     TEXT NOT NULL
) STRICT;

-- 待执行动作
CREATE TABLE effects (
  effect_id      TEXT PRIMARY KEY,
  command_id     TEXT NOT NULL,
  queue_key      TEXT NOT NULL,         -- 排队键：agent:<id>、merge:<项目>:<分支>、workspace:<id>、project:<id>、dot:<id>、system，不排队的用 immediate:<effectId>（5.5）
  effect_type    TEXT NOT NULL,
  payload_json   TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled')),
  attempt_count  INTEGER NOT NULL DEFAULT 0,
  stop_requested INTEGER NOT NULL DEFAULT 0,  -- 1：执行中被停止（4.5），不再重试，以"已取消"提交结果；重启时按 cancelled 处理
  available_at   TEXT NOT NULL,
  last_error     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  completed_at   TEXT
) STRICT;
CREATE INDEX effects_claimable ON effects(status, available_at);
CREATE INDEX effects_by_queue ON effects(queue_key, status, created_at);

-- 读模型
CREATE TABLE projects (project_id TEXT PRIMARY KEY, root_path TEXT NOT NULL UNIQUE, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;
CREATE TABLE command_configs (
  command_config_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
  kind   TEXT NOT NULL CHECK (kind IN ('check','init')),
  status TEXT NOT NULL CHECK (status IN ('proposed','approved','rejected','superseded')),
  payload_json TEXT NOT NULL
) STRICT;
CREATE TABLE workspaces (
  -- path 不设 UNIQUE：删掉的工作区保留原路径，同一个已有目录可以再次批准使用（m1-impl-notes）。
  workspace_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, path TEXT NOT NULL,
  kind   TEXT NOT NULL CHECK (kind IN ('project_root','existing_dir','worktree','merge_temp')),
  status TEXT NOT NULL CHECK (status IN ('creating','initializing','ready','init_failed','removing','removed')),
  payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX workspaces_path ON workspaces (path);
CREATE TABLE dots (
  dot_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('idle','running','paused','error','context_full')),
  current_session_id TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
) STRICT;
CREATE TABLE dot_projects (dot_id TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY (dot_id, project_id)) STRICT;
CREATE TABLE dot_sessions (
  dot_session_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active','ended')),
  nonce         TEXT NOT NULL,           -- 信封标记（3.3）
  system_prompt TEXT NOT NULL,           -- 会话开始时生成的系统提示词，原样保存
  tools_json    TEXT NOT NULL,           -- 会话开始时的工具集，原样保存
  started_at TEXT NOT NULL, ended_at TEXT, payload_json TEXT NOT NULL
) STRICT;
CREATE TABLE dot_messages (
  dot_session_id TEXT NOT NULL,
  ordinal        INTEGER NOT NULL,     -- 会话内从 0 开始连续编号
  message_id     TEXT NOT NULL UNIQUE,
  role           TEXT NOT NULL,
  excluded       INTEGER NOT NULL DEFAULT 0 CHECK (excluded IN (0,1)),  -- 1：以出错或中断结尾，不进入上下文（3.2）
  created_at     TEXT NOT NULL,
  message_json   TEXT NOT NULL,        -- pi 的消息原样存下
  PRIMARY KEY (dot_session_id, ordinal)
) STRICT;
CREATE TABLE dot_turns (
  dot_turn_id TEXT PRIMARY KEY, dot_session_id TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, error_kind TEXT,
  payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX dot_turns_by_session ON dot_turns(dot_session_id, started_at);
CREATE TABLE deliveries (
  delivery_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL,
  dot_session_id TEXT,                 -- 送进了哪个会话；没送达的为空
  status TEXT NOT NULL CHECK (status IN ('held','pending','delivered','dropped')),
  kind   TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('user','platform','agent','external')),
  created_at TEXT NOT NULL, delivered_at TEXT, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX deliveries_pending ON deliveries(dot_id, status, created_at);
CREATE TABLE work_orders (
  work_order_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('submitted','working','input_required','completed','partially_completed','failed','canceled','rejected')),
  origin TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
) STRICT;
CREATE TABLE agents (
  agent_id TEXT PRIMARY KEY, dot_id TEXT, work_order_id TEXT, workspace_id TEXT, account_id TEXT,
  driver TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','starting','running','waiting','finishing','idle','completed','limited','stopping','stopped','interrupted','failed','archived')),
  dedupe_key TEXT, native_thread_id TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX agents_by_dot ON agents(dot_id, status);
CREATE INDEX agents_by_work_order ON agents(work_order_id);
CREATE INDEX agents_by_dedupe ON agents(dot_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE TABLE agent_turns (
  turn_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
  status TEXT NOT NULL, native_turn_id TEXT, checkpoint_commit TEXT,
  started_at TEXT, completed_at TEXT, payload_json TEXT NOT NULL,   -- payload 里有汇报和改动范围检查结果
  UNIQUE (agent_id, ordinal)
) STRICT;
CREATE TABLE items (item_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, turn_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, UNIQUE (agent_id, ordinal)) STRICT;
CREATE TABLE requests (
  request_id TEXT PRIMARY KEY, agent_id TEXT, dot_id TEXT,
  kind   TEXT NOT NULL CHECK (kind IN ('agent_approval','agent_question','dot_question','workspace_request','spawn_approval','command_config_approval')),
  status TEXT NOT NULL CHECK (status IN ('pending','answered','resolved','expired','cancelled')),
  response_capability TEXT NOT NULL CHECK (response_capability IN ('live','message','not_resumable','platform')),
  created_at TEXT NOT NULL, resolved_at TEXT, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX requests_pending ON requests(status, created_at);
CREATE TABLE notifications (
  notification_id TEXT PRIMARY KEY, dot_id TEXT, agent_id TEXT, kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unread','read')),
  created_at TEXT NOT NULL, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX notifications_unread ON notifications(status, created_at);
CREATE TABLE accounts (account_id TEXT PRIMARY KEY, driver TEXT NOT NULL, limited_until TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;  -- payload 里是最近的额度快照
CREATE TABLE processes (
  process_id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('agent','check_run','workspace')), owner_id TEXT NOT NULL, agent_id TEXT,
  generation INTEGER NOT NULL, pid INTEGER NOT NULL, started_at_os TEXT NOT NULL, command_line TEXT NOT NULL,
  container  TEXT NOT NULL,            -- cgroup 路径或 Job 对象名（D-138）
  status     TEXT NOT NULL CHECK (status IN ('running','exited')),
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL             -- 比 5.7 多出的一列：完整快照（terminateReason、exitCode 没有单独的列）
) STRICT;
CREATE TABLE check_runs (
  check_run_id TEXT PRIMARY KEY,
  kind   TEXT NOT NULL CHECK (kind IN ('check','init','merge_check')),
  agent_id TEXT, merge_id TEXT, workspace_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','passed','failed','timed_out','cancelled')),
  started_at TEXT, completed_at TEXT, payload_json TEXT NOT NULL
) STRICT;
CREATE TABLE merges (
  merge_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, target_branch TEXT NOT NULL, source_branch TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','preparing','checking','applying','merged','conflicted','check_failed','blocked','failed')),
  merge_commit TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX merges_by_target ON merges(project_id, target_branch, status);
CREATE TABLE conflict_reports (
  project_id TEXT NOT NULL, branch_a TEXT NOT NULL, branch_b TEXT NOT NULL, fingerprint TEXT NOT NULL, reported_at TEXT NOT NULL,
  PRIMARY KEY (project_id, branch_a, branch_b, fingerprint)
) STRICT;                              -- 同样的冲突不重复提醒（6.6）
CREATE TABLE web_sessions (session_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_seen_at TEXT NOT NULL) STRICT;  -- 只存 Cookie 的哈希（7.4）
CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
CREATE TABLE secrets (secret_id TEXT PRIMARY KEY, ciphertext BLOB NOT NULL, nonce BLOB NOT NULL, updated_at TEXT NOT NULL) STRICT;

-- 投影高水位（重建时用）
CREATE TABLE projection_meta (name TEXT PRIMARY KEY, schema_version INTEGER NOT NULL, last_sequence INTEGER NOT NULL) STRICT;
