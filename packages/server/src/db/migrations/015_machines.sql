-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 7：SSH 服务器上的项目（m7-spec 12.5）。新表照"索引列 + payload_json"的写法，由 Projector 按 store/tables.ts 写入。
-- PROJECTION_SCHEMA_VERSION 升到 11，启动时按事件重建读模型，所以新列不回填（照 004～014）：
-- 老事件没有 machineId，由 core/memory.ts 的 upcastEntity 补 null（本机）；列里本机一律写空串，免得 UNIQUE 把 NULL 当成互不相同。
-- SQLite 改不了 UNIQUE、CHECK，projects、agent_runtimes 照 008、009 的办法整表重建，数据原样搬过去。字符串常量只能用单引号（DQS=0）。

-- 登记的服务器。名字唯一（决策函数先核对；这里兜底）。
CREATE TABLE machines (
  machine_id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
) STRICT;

-- 项目：根目录改成按机器唯一（同一个路径可以在本机和服务器上各登记一次）。空串是本机。
CREATE TABLE projects_new (
  project_id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL DEFAULT '',
  root_path TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  UNIQUE (machine_id, root_path)
) STRICT;
INSERT INTO projects_new (project_id, machine_id, root_path, updated_at, payload_json)
  SELECT project_id, '', root_path, updated_at, payload_json FROM projects;
DROP TABLE projects;
ALTER TABLE projects_new RENAME TO projects;

-- 工作区、Agent、进程记录：在哪台机器上（空串是本机）。工作区的冗余自项目。
ALTER TABLE workspaces ADD COLUMN machine_id TEXT NOT NULL DEFAULT '';
CREATE INDEX workspaces_by_machine ON workspaces(machine_id, status);
ALTER TABLE agents ADD COLUMN machine_id TEXT NOT NULL DEFAULT '';
CREATE INDEX agents_by_machine ON agents(machine_id, status);
ALTER TABLE processes ADD COLUMN machine_id TEXT NOT NULL DEFAULT '';
CREATE INDEX processes_by_machine ON processes(machine_id, status);

-- 外部智能体条目：source 加 machine（远端条目 rt:codex@<机器编号>、rt:claude@<机器编号>，m7-spec 8.1），加 machine_id。
-- 名字照旧全局唯一（agent_runtimes_by_name，007_agent_runtimes.sql）。
CREATE TABLE agent_runtimes_new (
  runtime_id TEXT PRIMARY KEY,
  kind   TEXT NOT NULL CHECK (kind IN ('codex','claude','acp')),
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('builtin','registry','local','machine')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  account_id TEXT NOT NULL,
  default_model TEXT,
  launch_json TEXT,
  model_api_json TEXT,
  claude_json TEXT,
  state  TEXT NOT NULL CHECK (state IN ('ready','not_installed','needs_auth','error','unknown')),
  status_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  machine_id TEXT NOT NULL DEFAULT ''
) STRICT;
INSERT INTO agent_runtimes_new (runtime_id, kind, name, source, enabled, account_id, default_model, launch_json, model_api_json, claude_json, state, status_json, created_at, updated_at, payload_json, machine_id)
  SELECT runtime_id, kind, name, source, enabled, account_id, default_model, launch_json, model_api_json, claude_json, state, status_json, created_at, updated_at, payload_json, '' FROM agent_runtimes;
DROP TABLE agent_runtimes;
ALTER TABLE agent_runtimes_new RENAME TO agent_runtimes;
CREATE UNIQUE INDEX agent_runtimes_by_name ON agent_runtimes(name);
CREATE INDEX agent_runtimes_by_machine ON agent_runtimes(machine_id);
