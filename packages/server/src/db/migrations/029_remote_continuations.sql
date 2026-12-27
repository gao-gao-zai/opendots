-- SPDX-License-Identifier: GPL-3.0-or-later
-- Explicitly retained structured pending work, encrypted with the owner vault.
-- No input messages, approvals, executable commands or access tokens survive.
CREATE TABLE remote_continuations (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  expires INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  command TEXT,
  item_index INTEGER
) STRICT;
CREATE INDEX remote_continuation_expiry ON remote_continuations(expires);
CREATE INDEX remote_continuation_source ON remote_continuations(source);
