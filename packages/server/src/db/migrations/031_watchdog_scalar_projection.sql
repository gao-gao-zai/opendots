-- SPDX-License-Identifier: GPL-3.0-or-later
-- One durable scalar projection serves board, current summaries and watchdog.
-- Keep source bodies authoritative and preserve the original current-summary columns.
DROP TRIGGER summary_insert;
DROP TRIGGER summary_update;
DROP TRIGGER summary_delete;
DROP TRIGGER all_order_insert;
DROP TRIGGER all_order_update;
DROP TRIGGER all_order_delete;
DROP TABLE current_order_summaries;
DROP VIEW all_order_fields;
ALTER TABLE all_order_summaries ADD COLUMN body_id TEXT;
ALTER TABLE all_order_summaries ADD COLUMN deadline_warned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE all_order_summaries ADD COLUMN unaccepted_warned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE all_order_summaries ADD COLUMN budget_usd REAL;
ALTER TABLE all_order_summaries ADD COLUMN budget_warned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE all_order_summaries ADD COLUMN budget_reached INTEGER NOT NULL DEFAULT 0;
CREATE VIEW all_order_fields AS
SELECT t.work_order_id, t.dot_id, t.issuer_dot_id, t.origin, t.status, t.updated_at,
  t.created_at AS created_at,
  json_extract(t.payload_json, '$.title') AS title,
  json_extract(t.payload_json, '$.managed.goalId') AS goal_id,
  json_extract(t.payload_json, '$.managed.goalTitle') AS goal_title,
  json_extract(t.payload_json, '$.managed.revision') AS revision,
  json_extract(t.payload_json, '$.managed.coordination.coordinatorId') AS coordinator_id,
  (t.status NOT IN ('completed','partially_completed','failed','canceled','rejected')
    AND COALESCE(json_extract(t.payload_json, '$.managed.paused'), 0) = 0
    AND json_extract(t.payload_json, '$.managed.blockedBy') IS NULL
    AND COALESCE(json_array_length(t.payload_json, '$.managed.originPermits'), 0) = 0) AS config_candidate,
  CASE
  WHEN json_extract(t.payload_json, '$.managed.recovery') IS NOT NULL AND json_extract(t.payload_json, '$.managed.recovery.confirmedAt') IS NULL THEN '执行结果待核实'
  WHEN t.status <> 'canceled' AND (json_extract(t.payload_json, '$.managed.blockedBy') IS NOT NULL OR COALESCE(json_extract(t.payload_json, '$.managed.changedHead'),0) <> 0
    OR (t.status NOT IN ('completed','partially_completed','failed','canceled','rejected') AND EXISTS (SELECT 1 FROM json_each(t.payload_json, '$.plan') p WHERE json_type(p.value,'$.managed') IS NOT NULL AND json_extract(p.value,'$.status')='blocked'))
    OR EXISTS (SELECT 1 FROM json_each(t.payload_json,'$.managed.criteria') c WHERE json_extract(c.value,'$.status')='failed' OR json_extract(c.value,'$.evidenceClearedAt') IS NOT NULL)) THEN '受阻任务'
  WHEN t.status IN ('completed','partially_completed','failed','canceled','rejected') THEN '最近交付结果'
  WHEN json_extract(t.payload_json, '$.managed.accepted') IS NULL AND COALESCE(json_extract(t.payload_json, '$.managed.paused'),0)=0 AND json_extract(t.payload_json, '$.managed.agentId') IS NULL AND t.status='working' THEN '待接单'
  ELSE NULL END AS inbox_group,
  json_type(t.payload_json, '$.managed') = 'object' AS managed,
  json_extract(t.payload_json, '$.managed.supersededBy') IS NULL AS current,
  json_extract(t.payload_json, '$.deadline') AS deadline,
  json_extract(t.payload_json, '$.closedAt') AS closed_at,
  COALESCE(json_extract(t.payload_json, '$.stall.count'),0) AS stall_count,
  COALESCE(json_extract(t.payload_json, '$.stall.level'),0) AS stall_level,
  COALESCE(json_extract(t.payload_json, '$.managed.paused'),0) AS paused,
  CASE WHEN json_type(t.payload_json, '$.managed') = 'object' THEN COALESCE(json_array_length(t.payload_json, '$.managed.criteria'),0) ELSE COALESCE(json_array_length(t.payload_json, '$.plan'),0) END AS progress_total,
  CASE WHEN json_type(t.payload_json, '$.managed') = 'object' THEN
    (SELECT COUNT(*) FROM json_each(t.payload_json, '$.managed.criteria') c WHERE json_extract(c.value, '$.status') = 'passed') ELSE
    (SELECT COUNT(*) FROM json_each(t.payload_json, '$.plan') p WHERE json_extract(p.value, '$.status') IN ('done','skipped')) END AS progress_done,
  CASE WHEN json_type(t.payload_json, '$.id')='text' THEN json_extract(t.payload_json, '$.id') ELSE NULL END AS body_id,
  COALESCE(json_extract(t.payload_json, '$.deadlineWarned'),0) AS deadline_warned,
  COALESCE(json_extract(t.payload_json, '$.unacceptedWarned'),0) AS unaccepted_warned,
  json_extract(t.payload_json, '$.budget.costUsd') AS budget_usd,
  COALESCE(json_extract(t.payload_json, '$.budget.warned'),0) AS budget_warned,
  COALESCE(json_extract(t.payload_json, '$.budget.reached'),0) AS budget_reached
FROM work_orders t;

UPDATE all_order_summaries SET (body_id, deadline_warned, unaccepted_warned, budget_usd, budget_warned, budget_reached) = (SELECT body_id, deadline_warned, unaccepted_warned, budget_usd, budget_warned, budget_reached FROM all_order_fields f WHERE f.work_order_id=all_order_summaries.work_order_id);

CREATE VIEW current_order_summaries AS
SELECT work_order_id, dot_id, issuer_dot_id, origin, status, updated_at,
  COALESCE(created_at,'') AS created_at, title, goal_id, goal_title, revision,
  coordinator_id, config_candidate, inbox_group
FROM all_order_summaries WHERE managed=1 AND current=1;
-- Cover the inbox count without a separate index on every managed order.
CREATE INDEX summary_creation ON all_order_summaries(COALESCE(created_at,'') DESC, work_order_id, inbox_group) WHERE managed=1 AND current=1;
CREATE INDEX summary_config ON all_order_summaries(COALESCE(created_at,'') DESC, work_order_id) WHERE managed=1 AND current=1 AND config_candidate=1;

CREATE TRIGGER all_order_insert AFTER INSERT ON work_orders BEGIN
  INSERT INTO all_order_summaries (work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group, managed, current, deadline, closed_at, stall_count, stall_level, paused, progress_total, progress_done, body_id, deadline_warned, unaccepted_warned, budget_usd, budget_warned, budget_reached) SELECT work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group, managed, current, deadline, closed_at, stall_count, stall_level, paused, progress_total, progress_done, body_id, deadline_warned, unaccepted_warned, budget_usd, budget_warned, budget_reached FROM all_order_fields WHERE work_order_id=NEW.work_order_id
    ON CONFLICT(work_order_id) DO UPDATE SET dot_id=excluded.dot_id, issuer_dot_id=excluded.issuer_dot_id, origin=excluded.origin, status=excluded.status, updated_at=excluded.updated_at, created_at=excluded.created_at, title=excluded.title, goal_id=excluded.goal_id, goal_title=excluded.goal_title, revision=excluded.revision, coordinator_id=excluded.coordinator_id, config_candidate=excluded.config_candidate, inbox_group=excluded.inbox_group, managed=excluded.managed, current=excluded.current, deadline=excluded.deadline, closed_at=excluded.closed_at, stall_count=excluded.stall_count, stall_level=excluded.stall_level, paused=excluded.paused, progress_total=excluded.progress_total, progress_done=excluded.progress_done, body_id=excluded.body_id, deadline_warned=excluded.deadline_warned, unaccepted_warned=excluded.unaccepted_warned, budget_usd=excluded.budget_usd, budget_warned=excluded.budget_warned, budget_reached=excluded.budget_reached
    WHERE all_order_summaries.dot_id IS NOT excluded.dot_id OR all_order_summaries.issuer_dot_id IS NOT excluded.issuer_dot_id OR all_order_summaries.origin IS NOT excluded.origin OR all_order_summaries.status IS NOT excluded.status OR all_order_summaries.updated_at IS NOT excluded.updated_at OR all_order_summaries.created_at IS NOT excluded.created_at OR all_order_summaries.title IS NOT excluded.title OR all_order_summaries.goal_id IS NOT excluded.goal_id OR all_order_summaries.goal_title IS NOT excluded.goal_title OR all_order_summaries.revision IS NOT excluded.revision OR all_order_summaries.coordinator_id IS NOT excluded.coordinator_id OR all_order_summaries.config_candidate IS NOT excluded.config_candidate OR all_order_summaries.inbox_group IS NOT excluded.inbox_group OR all_order_summaries.managed IS NOT excluded.managed OR all_order_summaries.current IS NOT excluded.current OR all_order_summaries.deadline IS NOT excluded.deadline OR all_order_summaries.closed_at IS NOT excluded.closed_at OR all_order_summaries.stall_count IS NOT excluded.stall_count OR all_order_summaries.stall_level IS NOT excluded.stall_level OR all_order_summaries.paused IS NOT excluded.paused OR all_order_summaries.progress_total IS NOT excluded.progress_total OR all_order_summaries.progress_done IS NOT excluded.progress_done OR all_order_summaries.body_id IS NOT excluded.body_id OR all_order_summaries.deadline_warned IS NOT excluded.deadline_warned OR all_order_summaries.unaccepted_warned IS NOT excluded.unaccepted_warned OR all_order_summaries.budget_usd IS NOT excluded.budget_usd OR all_order_summaries.budget_warned IS NOT excluded.budget_warned OR all_order_summaries.budget_reached IS NOT excluded.budget_reached;
END;
CREATE TRIGGER all_order_update AFTER UPDATE ON work_orders BEGIN
  DELETE FROM all_order_summaries WHERE work_order_id=OLD.work_order_id AND OLD.work_order_id<>NEW.work_order_id;
  INSERT INTO all_order_summaries (work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group, managed, current, deadline, closed_at, stall_count, stall_level, paused, progress_total, progress_done, body_id, deadline_warned, unaccepted_warned, budget_usd, budget_warned, budget_reached) SELECT work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group, managed, current, deadline, closed_at, stall_count, stall_level, paused, progress_total, progress_done, body_id, deadline_warned, unaccepted_warned, budget_usd, budget_warned, budget_reached FROM all_order_fields WHERE work_order_id=NEW.work_order_id
    ON CONFLICT(work_order_id) DO UPDATE SET dot_id=excluded.dot_id, issuer_dot_id=excluded.issuer_dot_id, origin=excluded.origin, status=excluded.status, updated_at=excluded.updated_at, created_at=excluded.created_at, title=excluded.title, goal_id=excluded.goal_id, goal_title=excluded.goal_title, revision=excluded.revision, coordinator_id=excluded.coordinator_id, config_candidate=excluded.config_candidate, inbox_group=excluded.inbox_group, managed=excluded.managed, current=excluded.current, deadline=excluded.deadline, closed_at=excluded.closed_at, stall_count=excluded.stall_count, stall_level=excluded.stall_level, paused=excluded.paused, progress_total=excluded.progress_total, progress_done=excluded.progress_done, body_id=excluded.body_id, deadline_warned=excluded.deadline_warned, unaccepted_warned=excluded.unaccepted_warned, budget_usd=excluded.budget_usd, budget_warned=excluded.budget_warned, budget_reached=excluded.budget_reached
    WHERE all_order_summaries.dot_id IS NOT excluded.dot_id OR all_order_summaries.issuer_dot_id IS NOT excluded.issuer_dot_id OR all_order_summaries.origin IS NOT excluded.origin OR all_order_summaries.status IS NOT excluded.status OR all_order_summaries.updated_at IS NOT excluded.updated_at OR all_order_summaries.created_at IS NOT excluded.created_at OR all_order_summaries.title IS NOT excluded.title OR all_order_summaries.goal_id IS NOT excluded.goal_id OR all_order_summaries.goal_title IS NOT excluded.goal_title OR all_order_summaries.revision IS NOT excluded.revision OR all_order_summaries.coordinator_id IS NOT excluded.coordinator_id OR all_order_summaries.config_candidate IS NOT excluded.config_candidate OR all_order_summaries.inbox_group IS NOT excluded.inbox_group OR all_order_summaries.managed IS NOT excluded.managed OR all_order_summaries.current IS NOT excluded.current OR all_order_summaries.deadline IS NOT excluded.deadline OR all_order_summaries.closed_at IS NOT excluded.closed_at OR all_order_summaries.stall_count IS NOT excluded.stall_count OR all_order_summaries.stall_level IS NOT excluded.stall_level OR all_order_summaries.paused IS NOT excluded.paused OR all_order_summaries.progress_total IS NOT excluded.progress_total OR all_order_summaries.progress_done IS NOT excluded.progress_done OR all_order_summaries.body_id IS NOT excluded.body_id OR all_order_summaries.deadline_warned IS NOT excluded.deadline_warned OR all_order_summaries.unaccepted_warned IS NOT excluded.unaccepted_warned OR all_order_summaries.budget_usd IS NOT excluded.budget_usd OR all_order_summaries.budget_warned IS NOT excluded.budget_warned OR all_order_summaries.budget_reached IS NOT excluded.budget_reached;
END;
CREATE TRIGGER all_order_delete AFTER DELETE ON work_orders BEGIN
  DELETE FROM all_order_summaries WHERE work_order_id=OLD.work_order_id;
END;

-- Replace the narrow stop-by-order index with a covering cost index.
DROP INDEX info_tasks_by_work_order;
CREATE INDEX info_tasks_by_work_order ON info_tasks(work_order_id, cost_usd) WHERE work_order_id IS NOT NULL;

CREATE INDEX watchdog_open_orders ON all_order_summaries(work_order_id) WHERE status NOT IN ('completed','partially_completed','failed','canceled','rejected');
