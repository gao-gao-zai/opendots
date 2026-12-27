-- SPDX-License-Identifier: GPL-3.0-or-later
-- All historical orders remain in this scalar projection, including unmanaged and
-- superseded orders used by the global numbering/index. Source bodies stay authoritative.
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
    (SELECT COUNT(*) FROM json_each(t.payload_json, '$.plan') p WHERE json_extract(p.value, '$.status') IN ('done','skipped')) END AS progress_done
FROM work_orders t;

CREATE TABLE all_order_summaries (
  work_order_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, issuer_dot_id TEXT, origin TEXT NOT NULL,
  status TEXT NOT NULL, updated_at TEXT NOT NULL, created_at TEXT,
  title TEXT, goal_id TEXT, goal_title TEXT, revision INTEGER, coordinator_id TEXT,
  config_candidate INTEGER NOT NULL, inbox_group TEXT,
  managed INTEGER, current INTEGER NOT NULL, deadline TEXT, closed_at TEXT,
  stall_count INTEGER NOT NULL, stall_level INTEGER NOT NULL, paused INTEGER NOT NULL,
  progress_total INTEGER NOT NULL, progress_done INTEGER NOT NULL
) STRICT;
INSERT INTO all_order_summaries SELECT * FROM all_order_fields;
CREATE INDEX all_order_creation ON all_order_summaries(created_at, work_order_id);
-- Board ordering starts with a computed bucket. Avoid indexing every progress timestamp twice.
CREATE INDEX all_order_dot ON all_order_summaries(dot_id, current, status);
CREATE INDEX all_order_issuer ON all_order_summaries(issuer_dot_id, current, status);
CREATE INDEX all_order_goal ON all_order_summaries(goal_id, current, work_order_id);

-- Replace 027's delete/reinsert maintenance. The current-only projection is now
-- derived from the same scalar row, avoiding a second parse of every large body.
DROP TRIGGER summary_insert;
DROP TRIGGER summary_update;
DROP TRIGGER summary_delete;
CREATE TRIGGER all_order_insert AFTER INSERT ON work_orders BEGIN
  INSERT INTO all_order_summaries (work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group, managed, current, deadline, closed_at, stall_count, stall_level, paused, progress_total, progress_done) SELECT * FROM all_order_fields WHERE work_order_id=NEW.work_order_id
    ON CONFLICT(work_order_id) DO UPDATE SET dot_id=excluded.dot_id, issuer_dot_id=excluded.issuer_dot_id, origin=excluded.origin, status=excluded.status, updated_at=excluded.updated_at, created_at=excluded.created_at, title=excluded.title, goal_id=excluded.goal_id, goal_title=excluded.goal_title, revision=excluded.revision, coordinator_id=excluded.coordinator_id, config_candidate=excluded.config_candidate, inbox_group=excluded.inbox_group, managed=excluded.managed, current=excluded.current, deadline=excluded.deadline, closed_at=excluded.closed_at, stall_count=excluded.stall_count, stall_level=excluded.stall_level, paused=excluded.paused, progress_total=excluded.progress_total, progress_done=excluded.progress_done
    WHERE all_order_summaries.dot_id IS NOT excluded.dot_id OR all_order_summaries.issuer_dot_id IS NOT excluded.issuer_dot_id OR all_order_summaries.origin IS NOT excluded.origin OR all_order_summaries.status IS NOT excluded.status OR all_order_summaries.updated_at IS NOT excluded.updated_at OR all_order_summaries.created_at IS NOT excluded.created_at OR all_order_summaries.title IS NOT excluded.title OR all_order_summaries.goal_id IS NOT excluded.goal_id OR all_order_summaries.goal_title IS NOT excluded.goal_title OR all_order_summaries.revision IS NOT excluded.revision OR all_order_summaries.coordinator_id IS NOT excluded.coordinator_id OR all_order_summaries.config_candidate IS NOT excluded.config_candidate OR all_order_summaries.inbox_group IS NOT excluded.inbox_group OR all_order_summaries.managed IS NOT excluded.managed OR all_order_summaries.current IS NOT excluded.current OR all_order_summaries.deadline IS NOT excluded.deadline OR all_order_summaries.closed_at IS NOT excluded.closed_at OR all_order_summaries.stall_count IS NOT excluded.stall_count OR all_order_summaries.stall_level IS NOT excluded.stall_level OR all_order_summaries.paused IS NOT excluded.paused OR all_order_summaries.progress_total IS NOT excluded.progress_total OR all_order_summaries.progress_done IS NOT excluded.progress_done;
END;
CREATE TRIGGER all_order_update AFTER UPDATE ON work_orders BEGIN
  DELETE FROM all_order_summaries WHERE work_order_id=OLD.work_order_id AND OLD.work_order_id<>NEW.work_order_id;
  INSERT INTO all_order_summaries (work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group, managed, current, deadline, closed_at, stall_count, stall_level, paused, progress_total, progress_done) SELECT * FROM all_order_fields WHERE work_order_id=NEW.work_order_id
    ON CONFLICT(work_order_id) DO UPDATE SET dot_id=excluded.dot_id, issuer_dot_id=excluded.issuer_dot_id, origin=excluded.origin, status=excluded.status, updated_at=excluded.updated_at, created_at=excluded.created_at, title=excluded.title, goal_id=excluded.goal_id, goal_title=excluded.goal_title, revision=excluded.revision, coordinator_id=excluded.coordinator_id, config_candidate=excluded.config_candidate, inbox_group=excluded.inbox_group, managed=excluded.managed, current=excluded.current, deadline=excluded.deadline, closed_at=excluded.closed_at, stall_count=excluded.stall_count, stall_level=excluded.stall_level, paused=excluded.paused, progress_total=excluded.progress_total, progress_done=excluded.progress_done
    WHERE all_order_summaries.dot_id IS NOT excluded.dot_id OR all_order_summaries.issuer_dot_id IS NOT excluded.issuer_dot_id OR all_order_summaries.origin IS NOT excluded.origin OR all_order_summaries.status IS NOT excluded.status OR all_order_summaries.updated_at IS NOT excluded.updated_at OR all_order_summaries.created_at IS NOT excluded.created_at OR all_order_summaries.title IS NOT excluded.title OR all_order_summaries.goal_id IS NOT excluded.goal_id OR all_order_summaries.goal_title IS NOT excluded.goal_title OR all_order_summaries.revision IS NOT excluded.revision OR all_order_summaries.coordinator_id IS NOT excluded.coordinator_id OR all_order_summaries.config_candidate IS NOT excluded.config_candidate OR all_order_summaries.inbox_group IS NOT excluded.inbox_group OR all_order_summaries.managed IS NOT excluded.managed OR all_order_summaries.current IS NOT excluded.current OR all_order_summaries.deadline IS NOT excluded.deadline OR all_order_summaries.closed_at IS NOT excluded.closed_at OR all_order_summaries.stall_count IS NOT excluded.stall_count OR all_order_summaries.stall_level IS NOT excluded.stall_level OR all_order_summaries.paused IS NOT excluded.paused OR all_order_summaries.progress_total IS NOT excluded.progress_total OR all_order_summaries.progress_done IS NOT excluded.progress_done;
END;
CREATE TRIGGER all_order_delete AFTER DELETE ON work_orders BEGIN
  DELETE FROM all_order_summaries WHERE work_order_id=OLD.work_order_id;
END;
CREATE TRIGGER summary_insert AFTER INSERT ON all_order_summaries BEGIN
  INSERT INTO current_order_summaries (work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group) SELECT work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, COALESCE(created_at,''), title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group FROM all_order_summaries WHERE work_order_id=NEW.work_order_id AND managed=1 AND current=1
    ON CONFLICT(work_order_id) DO UPDATE SET dot_id=excluded.dot_id, issuer_dot_id=excluded.issuer_dot_id, origin=excluded.origin, status=excluded.status, updated_at=excluded.updated_at, created_at=excluded.created_at, title=excluded.title, goal_id=excluded.goal_id, goal_title=excluded.goal_title, revision=excluded.revision, coordinator_id=excluded.coordinator_id, config_candidate=excluded.config_candidate, inbox_group=excluded.inbox_group
    WHERE current_order_summaries.dot_id IS NOT excluded.dot_id OR current_order_summaries.issuer_dot_id IS NOT excluded.issuer_dot_id OR current_order_summaries.origin IS NOT excluded.origin OR current_order_summaries.status IS NOT excluded.status OR current_order_summaries.updated_at IS NOT excluded.updated_at OR current_order_summaries.created_at IS NOT excluded.created_at OR current_order_summaries.title IS NOT excluded.title OR current_order_summaries.goal_id IS NOT excluded.goal_id OR current_order_summaries.goal_title IS NOT excluded.goal_title OR current_order_summaries.revision IS NOT excluded.revision OR current_order_summaries.coordinator_id IS NOT excluded.coordinator_id OR current_order_summaries.config_candidate IS NOT excluded.config_candidate OR current_order_summaries.inbox_group IS NOT excluded.inbox_group;
END;
CREATE TRIGGER summary_update AFTER UPDATE ON all_order_summaries BEGIN
  DELETE FROM current_order_summaries WHERE work_order_id=OLD.work_order_id AND
    (OLD.work_order_id<>NEW.work_order_id OR NEW.managed IS NOT 1 OR NEW.current<>1);
  INSERT INTO current_order_summaries (work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, created_at, title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group) SELECT work_order_id, dot_id, issuer_dot_id, origin, status, updated_at, COALESCE(created_at,''), title, goal_id, goal_title, revision, coordinator_id, config_candidate, inbox_group FROM all_order_summaries WHERE work_order_id=NEW.work_order_id AND managed=1 AND current=1
    ON CONFLICT(work_order_id) DO UPDATE SET dot_id=excluded.dot_id, issuer_dot_id=excluded.issuer_dot_id, origin=excluded.origin, status=excluded.status, updated_at=excluded.updated_at, created_at=excluded.created_at, title=excluded.title, goal_id=excluded.goal_id, goal_title=excluded.goal_title, revision=excluded.revision, coordinator_id=excluded.coordinator_id, config_candidate=excluded.config_candidate, inbox_group=excluded.inbox_group
    WHERE current_order_summaries.dot_id IS NOT excluded.dot_id OR current_order_summaries.issuer_dot_id IS NOT excluded.issuer_dot_id OR current_order_summaries.origin IS NOT excluded.origin OR current_order_summaries.status IS NOT excluded.status OR current_order_summaries.updated_at IS NOT excluded.updated_at OR current_order_summaries.created_at IS NOT excluded.created_at OR current_order_summaries.title IS NOT excluded.title OR current_order_summaries.goal_id IS NOT excluded.goal_id OR current_order_summaries.goal_title IS NOT excluded.goal_title OR current_order_summaries.revision IS NOT excluded.revision OR current_order_summaries.coordinator_id IS NOT excluded.coordinator_id OR current_order_summaries.config_candidate IS NOT excluded.config_candidate OR current_order_summaries.inbox_group IS NOT excluded.inbox_group;
END;
CREATE TRIGGER summary_delete AFTER DELETE ON all_order_summaries BEGIN
  DELETE FROM current_order_summaries WHERE work_order_id=OLD.work_order_id;
END;
