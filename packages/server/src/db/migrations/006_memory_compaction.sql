-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 3：记忆、用户档案、压缩（m3-spec 8.7）。新表照"索引列 + payload_json"的写法，由 Projector 按 store/tables.ts 写入；
-- PROJECTION_SCHEMA_VERSION 升到 5，启动时按事件重建读模型，所以这里不回填（照 004、005）。字符串常量只能用单引号（DQS=0）。

CREATE TABLE memories (
  memory_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('live','deleted')),
  type   TEXT NOT NULL CHECK (type IN ('preference','fact','procedure','lesson','reference')),
  title TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX memories_by_dot ON memories(dot_id, status, updated_at);

CREATE TABLE memory_usage (
  memory_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL,
  use_count INTEGER NOT NULL, last_used_at TEXT, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX memory_usage_by_dot ON memory_usage(dot_id, last_used_at);

CREATE TABLE memory_writes (
  memory_write_id TEXT PRIMARY KEY, scope TEXT NOT NULL, rev INTEGER NOT NULL, memory_id TEXT,
  op      TEXT NOT NULL CHECK (op IN ('create','update','delete','restore','profile')),
  by_kind TEXT NOT NULL CHECK (by_kind IN ('dot','user')),
  at TEXT NOT NULL, payload_json TEXT NOT NULL,
  UNIQUE (scope, rev)
) STRICT;
CREATE INDEX memory_writes_by_memory ON memory_writes(memory_id, rev);

CREATE TABLE memory_repos (
  scope TEXT PRIMARY KEY, head_rev INTEGER NOT NULL, committed_rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL, payload_json TEXT NOT NULL
) STRICT;

CREATE TABLE user_profile (
  profile_id TEXT PRIMARY KEY CHECK (profile_id = 'profile'),
  rev INTEGER NOT NULL, updated_at TEXT, payload_json TEXT NOT NULL
) STRICT;

CREATE TABLE dot_compactions (
  dot_compaction_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, dot_session_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('threshold','emergency','manual')),
  status  TEXT NOT NULL CHECK (status IN ('saving_memory','summarizing','swapping','completed','failed')),
  started_at TEXT NOT NULL, ended_at TEXT, cost_usd REAL, payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX dot_compactions_by_dot ON dot_compactions(dot_id, started_at);

-- 记忆全文索引（4.1）。由 Projector 在写 memories 时同步维护；只放 live 的。按 rowid 删改，rowid 记在 memory_fts_rows。
CREATE VIRTUAL TABLE memory_fts USING fts5(
  memory_id UNINDEXED, dot_id UNINDEXED, title, description, body, tokenize = 'trigram'
);
CREATE TABLE memory_fts_rows (memory_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL) STRICT;

-- 每小时次数上限、重启时找进行中的压缩，都要按 Dot 查压缩记录。
CREATE INDEX dot_compactions_open ON dot_compactions(dot_id) WHERE status NOT IN ('completed','failed');
