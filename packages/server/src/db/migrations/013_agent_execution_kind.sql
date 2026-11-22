-- SPDX-License-Identifier: GPL-3.0-or-later
ALTER TABLE agents ADD COLUMN execution_kind TEXT NOT NULL DEFAULT 'workspace'
  CHECK (execution_kind IN ('workspace', 'host'));
CREATE INDEX idx_agents_execution_kind_status ON agents(execution_kind, status);
