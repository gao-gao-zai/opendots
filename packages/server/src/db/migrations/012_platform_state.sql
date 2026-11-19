-- SPDX-License-Identifier: GPL-3.0-or-later
-- 里程碑 5：平台自己的状态（m5-spec 9.6、10.5、13.4）。两行：vault（VaultState，不含任何密钥材料）、data_dir（DataDirState），
-- 由 vault.updated、data_dir.updated 投影，重建读模型时按事件重建。老数据目录没有这两行，第一次启动时补记。
CREATE TABLE platform_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
