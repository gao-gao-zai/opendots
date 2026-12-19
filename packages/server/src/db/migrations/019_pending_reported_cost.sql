-- SPDX-License-Identifier: GPL-3.0-or-later
-- 启动对账只查已有自报差额、还没记账的轮次。老事件没有这个字段，不需要补数据。
CREATE INDEX agent_turns_pending_reported_cost
  ON agent_turns(json_extract(payload_json, '$.reportedCost.lastUsd'))
  WHERE json_extract(payload_json, '$.reportedCost.lastUsd') IS NOT NULL;
