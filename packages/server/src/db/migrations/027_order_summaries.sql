-- SPDX-License-Identifier: GPL-3.0-or-later
-- A small read projection only. Approval and execution always read the source orders.
-- Use a view to keep the one-time upgrade and incremental projection identical.
CREATE VIEW current_order_fields AS
SELECT t.work_order_id, t.dot_id, t.issuer_dot_id, t.origin, t.status, t.updated_at,
  COALESCE(t.created_at, '') AS created_at,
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
  ELSE NULL END AS inbox_group
FROM work_orders t
WHERE json_type(t.payload_json, '$.managed') = 'object'
  AND json_extract(t.payload_json, '$.managed.supersededBy') IS NULL;

CREATE TABLE current_order_summaries (
  work_order_id TEXT PRIMARY KEY, dot_id TEXT NOT NULL, issuer_dot_id TEXT, origin TEXT NOT NULL,
  status TEXT NOT NULL, updated_at TEXT NOT NULL, created_at TEXT NOT NULL,
  title TEXT, goal_id TEXT, goal_title TEXT, revision INTEGER, coordinator_id TEXT,
  config_candidate INTEGER NOT NULL, inbox_group TEXT
) STRICT;
INSERT INTO current_order_summaries SELECT * FROM current_order_fields;
CREATE INDEX summary_creation ON current_order_summaries(created_at DESC, work_order_id);
CREATE INDEX summary_config ON current_order_summaries(created_at DESC, work_order_id) WHERE config_candidate = 1;
CREATE TRIGGER summary_insert AFTER INSERT ON work_orders BEGIN
  DELETE FROM current_order_summaries WHERE work_order_id = NEW.work_order_id;
  INSERT INTO current_order_summaries SELECT * FROM current_order_fields WHERE work_order_id = NEW.work_order_id;
END;
CREATE TRIGGER summary_update AFTER UPDATE ON work_orders BEGIN
  DELETE FROM current_order_summaries WHERE work_order_id = OLD.work_order_id;
  INSERT INTO current_order_summaries SELECT * FROM current_order_fields WHERE work_order_id = NEW.work_order_id;
END;
CREATE TRIGGER summary_delete AFTER DELETE ON work_orders BEGIN
  DELETE FROM current_order_summaries WHERE work_order_id = OLD.work_order_id;
END;
