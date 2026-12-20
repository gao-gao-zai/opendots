// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { HttpError } from "../http/errors.ts";

const encoded = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/);
export const Assertion = z.strictObject({
  id: encoded, client: encoded.max(8192), auth: encoded, signature: encoded.max(128),
  user: encoded.nullable(),
});
export const Enrollment = z.strictObject({ spki: encoded, proof: Assertion });
export const Confirmation = z.strictObject({ action: z.string().max(128), proof: Assertion });
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest();
function deny(): never { throw new HttpError("forbidden", "本人验证未通过或已失效，请重新核对"); }
function decode(input: string) {
  const data = Buffer.from(input, "base64url");
  if (data.toString("base64url") !== input) deny();
  return data;
}

export type RegisteredKey = {
  id: string; spki: string; fingerprint: string; counter: number; backupEligible?: boolean;
};
export function candidateKey(id: string, spki: string): RegisteredKey {
  if (decode(id).length > 1023) deny();
  const fingerprint = sha(decode(spki)).toString("hex").slice(0, 32);
  return { id, spki, fingerprint, counter: 0 };
}

export function relyingParty(origin: string) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || isIP(url.hostname) ||
      !url.hostname.includes(".") || url.hostname.endsWith(".")) deny();
  return url.hostname;
}

// 印记由主控保存，浏览器不能在回传时改写动作。一次只允许该设备核验一个动作。
export function challenge(origin: string, device: string, stamp: string, expires: number) {
  const rpId = relyingParty(origin);
  const nonce = randomBytes(32).toString("base64url");
  return { rpId, origin, expires, stamp, challenge: sha(JSON.stringify([nonce, origin, device, stamp, expires])).toString("base64url") };
}

// 主控显式信任经核对的 SPKI；不接受客户端自行声明“已验证”。登记同样需要一次签名证明。
// WebAuthn §7.2，只允许无扩展的 ES256 断言。没有硬件证明，不据此断言物理设备身份。
export function verifyAssertion(key: RegisteredKey, proof: z.infer<typeof Assertion>, origin: string,
    device: string, expected: ReturnType<typeof challenge>) {
  try {
    if (proof.id !== key.id || expected.expires <= Date.now() || expected.origin !== origin || expected.rpId !== relyingParty(origin) ||
        (proof.user !== null && !decode(proof.user).equals(Buffer.from(device)))) deny();
    const client = decode(proof.client);
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(client));
    if (data.type !== "webauthn.get" || data.origin !== origin || data.challenge !== expected.challenge ||
        (data.crossOrigin !== undefined && data.crossOrigin !== false) || data.topOrigin !== undefined) deny();
    const auth = decode(proof.auth);
    if (auth.length !== 37 || !auth.subarray(0, 32).equals(sha(expected.rpId))) deny();
    const flags = auth[32]!;
    const backup = !!(flags & 8);
    if ((flags & 0xc5) !== 5 || (!backup && (flags & 16) !== 0) ||
        (key.backupEligible !== undefined && key.backupEligible !== backup)) deny();
    const counter = auth.readUInt32BE(33);
    if ((counter || key.counter) && counter <= key.counter) deny();
    const der = decode(key.spki);
    const publicKey = createPublicKey({ key: der, type: "spki", format: "der" });
    if (publicKey.asymmetricKeyType !== "ec" || publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
        !publicKey.export({ format: "der", type: "spki" }).equals(der) ||
        !verify("sha256", Buffer.concat([auth, sha(client)]), publicKey, decode(proof.signature))) deny();
    key.counter = counter;
    key.backupEligible = backup;
  } catch { deny(); }
}
