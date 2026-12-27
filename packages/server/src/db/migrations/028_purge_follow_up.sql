-- SPDX-License-Identifier: GPL-3.0-or-later
-- A purge rewrites the evidence before the asynchronous memory rebuild and audit command.
-- Preserve only affected addresses across a failed rebuild, never a copy of the evidence.
CREATE TABLE purge_follow_up (
  work_order_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL
) STRICT;
