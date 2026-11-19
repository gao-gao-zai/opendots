// SPDX-License-Identifier: GPL-3.0-or-later
export { FileSecretVault, type FileSecretVaultOptions } from "./vault.ts";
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
