-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 4：外部智能体条目（m4-spec 2.2、13.2）。新表照"索引列 + payload_json"的写法，由 Projector 按 store/tables.ts 写入；
-- 列照 2.2 节，JSON 字段存成文本。PROJECTION_SCHEMA_VERSION 升到 7，启动时按事件重建读模型，所以这里不回填（照 004～006）：
-- 老事件（没有 runtimeId）由 core/memory.ts 的 upcastEntity 投影成 rt:codex、Codex 的能力常量、effectiveNetwork 等于 network。
-- agents.driver、accounts.driver 本来就是文本，不用改。字符串常量只能用单引号（DQS=0）。

CREATE TABLE agent_runtimes (
  runtime_id TEXT PRIMARY KEY,
  kind   TEXT NOT NULL CHECK (kind IN ('codex','claude','acp')),
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('builtin','registry','local')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  account_id TEXT NOT NULL,
  default_model TEXT,
  launch_json TEXT,
  model_api_json TEXT,
  claude_json TEXT,
  -- 最近一次检测的结果：整块 JSON，另把状态单放一列（Dot 和网页按它筛）。
  state  TEXT NOT NULL CHECK (state IN ('ready','not_installed','needs_auth','error','unknown')),
  status_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
) STRICT;
-- 名字全局唯一（m4-spec 8.1，Dot 在 agent_spawn 里按名字选）。决策函数先核对；这里兜底。
CREATE UNIQUE INDEX agent_runtimes_by_name ON agent_runtimes(name);

ALTER TABLE agents ADD COLUMN runtime_id TEXT;
ALTER TABLE agents ADD COLUMN level_requested TEXT CHECK (level_requested IN ('read_only','ask','workspace_write','full_access'));
ALTER TABLE agents ADD COLUMN effective_network INTEGER CHECK (effective_network IN (0,1));
ALTER TABLE agents ADD COLUMN capabilities TEXT;
ALTER TABLE agents ADD COLUMN state_dir TEXT;
ALTER TABLE agents ADD COLUMN cost_usd REAL;
-- 删条目要查有没有 Agent 在用（已归档的也算），改 Claude 认证方式要查未归档的（m4-spec 2.3、5.3）。
CREATE INDEX agents_by_runtime ON agents(runtime_id, status);

ALTER TABLE accounts ADD COLUMN runtime_id TEXT;
