-- SPDX-License-Identifier: GPL-3.0-or-later
-- 新审批种类沿用请求状态机，保留已有请求与索引。
CREATE TABLE requests_workflow (
  request_id TEXT PRIMARY KEY, agent_id TEXT, dot_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('workflow_approval', 'agent_approval', 'agent_question', 'dot_question', 'workspace_request', 'spawn_approval', 'command_config_approval', 'dot_proposal', 'info_approval', 'schedule_request')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'resolved', 'expired', 'cancelled')),
  response_capability TEXT NOT NULL CHECK (response_capability IN ('live', 'message', 'not_resumable', 'platform')),
  created_at TEXT NOT NULL, resolved_at TEXT, payload_json TEXT NOT NULL
) STRICT;
INSERT INTO requests_workflow (request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json)
  SELECT request_id, agent_id, dot_id, kind, status, response_capability, created_at, resolved_at, payload_json FROM requests;
DROP TABLE requests;
ALTER TABLE requests_workflow RENAME TO requests;
CREATE INDEX requests_pending ON requests(status, created_at);

CREATE TABLE skill_packages (
  skill_package_id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL,
  version TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  source TEXT NOT NULL CHECK (source IN ('builtin', 'imported')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX idx_skill_packages_skill_version ON skill_packages(skill_id, version);
CREATE INDEX idx_skill_packages_enabled ON skill_packages(enabled);

CREATE TABLE model_profiles (
  model_profile_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  origin TEXT NOT NULL CHECK (origin IN ('builtin', 'user')),
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX idx_model_profiles_provider ON model_profiles(provider);

CREATE TABLE workflows (
  workflow_id TEXT PRIMARY KEY,
  dot_id TEXT NOT NULL,
  work_order_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('proposed', 'awaiting_approval', 'designing', 'design_ready', 'implementing', 'consulting', 'verifying', 'completed', 'blocked', 'cancelled', 'failed')),
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX idx_workflows_work_order ON workflows(work_order_id, updated_at);
CREATE INDEX idx_workflows_dot_state ON workflows(dot_id, state);

CREATE TABLE workflow_artifacts (
  workflow_artifact_id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  dot_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('design', 'consultation', 'implementation_report', 'verification_report')),
  version INTEGER NOT NULL,
  source_agent_id TEXT NOT NULL,
  source_turn_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
) STRICT;
CREATE INDEX idx_workflow_artifacts_workflow ON workflow_artifacts(workflow_id, revision, created_at);
CREATE INDEX idx_workflow_artifacts_operation ON workflow_artifacts(operation_id);
