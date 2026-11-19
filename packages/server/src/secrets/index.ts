// SPDX-License-Identifier: GPL-3.0-or-later
export { FileSecretVault, type FileSecretVaultOptions } from "./vault.ts";
export { VaultManager, UNLOCK_FAILURE_ALERT, type VaultEvent, type VaultInfo, type VaultManagerOptions, type VaultStatus } from "./manager.ts";
export {
  KDF_DEFAULTS,
  KDF_LIMITS,
  keyIdOf,
  nextFileOf,
  nodeArgon2id,
  parseKeyFile,
  passphraseProblem,
  readKeyFile,
  serializeHeader,
  unwrapKey,
  wrapKey,
  MasterKeyFileError,
  type Argon2Fn,
  type KdfLimits,
  type KdfParams,
  type ParsedKeyFile,
  type PassphraseHeader,
} from "./key-file.ts";
export { checkVaultKey, recoverNextFile, VaultKeyMismatchError, VaultRecoveryError, type NextRecovery, type PendingVaultRecord } from "./recovery.ts";
export { RetryLaterError, VaultBusyError, VaultLockedError, VaultStateError, WrongPassphraseError } from "./errors.ts";
export {
  loadOrCreateMasterKey,
  encryptValue,
  decryptValue,
  MASTER_KEY_BYTES,
  NONCE_BYTES,
  TAG_BYTES,
  type RandomBytes,
} from "./crypto.ts";
export {
  createRedactor,
  PLATFORM_TOKEN_NAME,
  redactEvent,
  redactPlatformTokens,
  secretPlaceholder,
  SECRET_MIN_LENGTH,
  type Redactor,
  type SecretValue,
} from "./redact.ts";
export { purgeLeak, LEAKED_VALUE_NAME, type PurgeLeakReport, type PurgeLeakRequest, type PurgeTouched } from "./purge.ts";
