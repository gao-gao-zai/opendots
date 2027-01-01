-- SPDX-License-Identifier: GPL-3.0-or-later
-- The existing all_order_summaries captures status, routing, revision and inbox
-- reason. Keep only the exceptions needed to avoid showing an old acceptance as
-- a current delivery. Never duplicate evidence, prompts or approval payloads.
CREATE VIEW activity_invalid_evidence AS
  SELECT work_order_id,
    max(json_extract(c.value,'$.evidenceClearedAt') IS NOT NULL) AS cleared
  FROM work_orders w, json_each(w.payload_json,'$.managed.criteria') c
  WHERE json_extract(c.value,'$.evidenceExpiredAt') IS NOT NULL
     OR json_extract(c.value,'$.evidenceClearedAt') IS NOT NULL
  GROUP BY work_order_id;
CREATE TABLE activity_invalid_orders (
  work_order_id TEXT PRIMARY KEY,
  cleared INTEGER NOT NULL
) STRICT;
INSERT INTO activity_invalid_orders SELECT * FROM activity_invalid_evidence;

CREATE TRIGGER activity_insert AFTER INSERT ON work_orders BEGIN
  INSERT INTO activity_invalid_orders SELECT * FROM activity_invalid_evidence WHERE work_order_id=NEW.work_order_id;
END;
CREATE TRIGGER activity_update AFTER UPDATE OF payload_json ON work_orders BEGIN
  DELETE FROM activity_invalid_orders WHERE work_order_id=OLD.work_order_id;
  INSERT INTO activity_invalid_orders SELECT * FROM activity_invalid_evidence WHERE work_order_id=NEW.work_order_id;
END;
CREATE TRIGGER activity_delete AFTER DELETE ON work_orders BEGIN
  DELETE FROM activity_invalid_orders WHERE work_order_id=OLD.work_order_id;
END;
CREATE INDEX activity_request_owner ON requests(dot_id, request_id);
CREATE INDEX activity_order_owner ON all_order_summaries(dot_id, work_order_id) WHERE current=1;
CREATE INDEX activity_order_coordinator ON all_order_summaries(coordinator_id, work_order_id) WHERE current=1;

-- Same unresolved-cost predicate as core/goal-cost.ts. Index only the
-- exceptions, so reading a page does not walk every turn or decode its report.
CREATE INDEX activity_unsettled ON agent_turns(work_order_id) WHERE status<>'running'
  AND work_order_id IS NOT NULL AND (cost_source IS NULL OR cost_source='unknown_auth' OR
  (cost_source<>'unmetered' AND (cost_usd IS NULL OR COALESCE(json_extract(payload_json,'$.spend.complete'),0)=0
    OR json_array_length(payload_json,'$.spend.unpricedModels')>0)));
CREATE VIEW activity_costs AS SELECT work_order_id FROM agent_turns WHERE status<>'running'
  AND work_order_id IS NOT NULL AND (cost_source IS NULL OR cost_source='unknown_auth' OR
  (cost_source<>'unmetered' AND (cost_usd IS NULL OR COALESCE(json_extract(payload_json,'$.spend.complete'),0)=0
    OR json_array_length(payload_json,'$.spend.unpricedModels')>0)));
