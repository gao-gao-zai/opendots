-- SPDX-License-Identifier: GPL-3.0-or-later
-- Antigravity runtime support: widen agent_runtimes.kind CHECK to include 'antigravity'
-- and add antigravity_json column. Rebuild table cleanly per SQLite STRICT conventions.
CREATE TABLE agent_runtimes_new (
  runtime_id TEXT PRIMARY KEY,
  kind   TEXT NOT NULL CHECK (kind IN ('codex','claude','acp','builtin','antigravity')),
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('builtin','registry','local','machine')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  account_id TEXT NOT NULL,
  default_model TEXT,
  launch_json TEXT,
  model_api_json TEXT,
  claude_json TEXT,
  builtin_json TEXT,
  antigravity_json TEXT,
  state  TEXT NOT NULL CHECK (state IN ('ready','not_installed','needs_auth','error','unknown')),
  status_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  machine_id TEXT NOT NULL DEFAULT ''
) STRICT;

INSERT INTO agent_runtimes_new (
  runtime_id, kind, name, source, enabled, account_id, default_model,
  launch_json, model_api_json, claude_json, builtin_json, antigravity_json,
  state, status_json, created_at, updated_at, payload_json, machine_id
)
  SELECT
    runtime_id, kind, name, source, enabled, account_id, default_model,
    launch_json, model_api_json, claude_json, builtin_json, NULL,
    state, status_json, created_at, updated_at, payload_json, machine_id
  FROM agent_runtimes;

DROP TABLE agent_runtimes;
ALTER TABLE agent_runtimes_new RENAME TO agent_runtimes;
CREATE UNIQUE INDEX agent_runtimes_by_name ON agent_runtimes(name);
CREATE INDEX agent_runtimes_by_machine ON agent_runtimes(machine_id);
