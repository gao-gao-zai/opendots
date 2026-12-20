-- SPDX-License-Identifier: GPL-3.0-or-later
-- Transient owner-only results. The permanent no-resend marker lives in command_receipts.
CREATE TABLE goal_receipts (
  request_hash TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES web_sessions(session_hash) ON DELETE CASCADE,
  expires_ms INTEGER NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL
) STRICT;
CREATE INDEX goal_receipts_expiry ON goal_receipts(expires_ms);
