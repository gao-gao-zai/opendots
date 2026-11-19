// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库（D-134）：里程碑 5 改写成 VaultManager（secrets/manager.ts，m5-spec 9.5）。FileSecretVault 留作老名字：
// 读、加密、脱敏的接口不变，`new FileSecretVault({ keyFile, db, feed })` 照旧读或新建原始格式的主密钥文件。
export { VaultManager as FileSecretVault, type VaultManagerOptions as FileSecretVaultOptions } from "./manager.ts";
