-- SPDX-License-Identifier: GPL-3.0-or-later
-- Only loaded sessions with pending input may need steering on every command.
CREATE INDEX agents_pending_steer ON agents(agent_id)
WHERE status='running' AND json_extract(payload_json,'$.sessionLoaded')=1
  AND (json_array_length(payload_json,'$.pendingAnswerRequestIds')>0 OR json_array_length(payload_json,'$.outbox')>0);
