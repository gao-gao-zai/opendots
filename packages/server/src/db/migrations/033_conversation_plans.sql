-- SPDX-License-Identifier: GPL-3.0-or-later
-- Encrypted transient previews already cascade on session revocation.
-- Keep only references in the durable, transactionally committed command receipt.
CREATE INDEX conversation_plan_owner ON goal_receipts(session_hash, request_hash, expires_ms)
  WHERE request_hash GLOB 'plan:*';
CREATE INDEX conversation_plan_lookup ON goal_receipts(substr(request_hash,-36))
  WHERE request_hash GLOB 'plan:*';
CREATE UNIQUE INDEX conversation_plan_action ON command_receipts(
    json_extract(result_json, '$.planId'), json_extract(result_json, '$.index'))
  WHERE command_type = 'goal.approve_plan' AND status = 'accepted';
