// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库的网页接口（http/vault.ts，m5-spec 9.7、9.9～9.11、11.1）：密钥库抛的错按错误码回（403 wrong_passphrase、429 busy 带
// retryAfterMs 和 Retry-After、409）；请求体格式不对 400，回的内容和日志都不带口令；切换要关口打开；令牌一律 403 web_only；
// OpenAPI 里口令字段是 format: password。密钥库本身的状态机在 secrets/manager.test.ts，走真服务的在 app-vault-http.test.ts。
import type { Gate } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { RetryLaterError, VaultBusyError, VaultLockedError, VaultStateError, WrongPassphraseError } from "../secrets/errors.ts";
import type { VaultInfo } from "../secrets/manager.ts";
import { API, tokenHarness } from "./m5-d-harness.ts";
import { buildOpenApiDocument } from "./openapi.ts";
import type { VaultControl } from "./vault.ts";

const SECRET_PASS = "plaintext-passphrase-never-logged-7f3a";

const INFO: VaultInfo = {
  mode: "passphrase",
  state: "locked",
  keyFile: "/keys/master.key",
  keyId: "k1",
  kdf: { alg: "argon2id", memoryKiB: 65536, passes: 3, parallelism: 4 },
  failedAttempts: 0,
  retryAfterMs: 0,
  secretCount: 2,
  undecryptable: [],
  notReplaced: [],
  replaced: [],
  argon2Supported: true,
  renamePending: false,
  lastUnlockFailedAttempts: null,
  notice: null,
};

interface Call {
  op: string;
  args: unknown[];
}

/** 记下调用；下一次调用要抛的错放在 fail 里。 */
function fakeControl() {
  const calls: Call[] = [];
  const state = { fail: null as Error | null, info: { ...INFO } };
  const step = async <T>(op: string, args: unknown[], ok: T): Promise<T> => {
    calls.push({ op, args });
    const f = state.fail;
    state.fail = null;
    if (f) throw f;
    return ok;
  };
  const control: VaultControl = {
    info: () => state.info,
    unlock: (p) => step("unlock", [p], { failedAttempts: 0 }),
    reset: (input) => step("reset", [input], { keyId: "k2", deleted: ["A", "B"] }),
    enablePassphrase: (p) => step("enablePassphrase", [p], { keyId: "k2", secrets: 2 }),
    changePassphrase: (cur, next) => step("changePassphrase", [cur, next], { keyId: "k1" }),
    disablePassphrase: (cur) => step("disablePassphrase", [cur], { keyId: "k1" }),
    rotate: (cur) => step("rotate", [cur], { keyId: "k3", secrets: 2 }),
  };
  return { control, calls, state };
}

async function rig(gate: Gate = "open") {
  const g = { gate };
  const f = fakeControl();
  const h = await tokenHarness({ vaultControl: f.control, gate: () => g.gate });
  return { h, g, ...f };
}

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

describe("密钥库的网页接口", () => {
  it("GET /vault 回密钥库的状态；解锁成功回结果和解锁后的状态", async () => {
    const { h, calls } = await rig("locked");
    const res = await h.request("GET", `${API}/vault`);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual(INFO);
    const u = await h.request("POST", `${API}/vault/unlock`, { body: { passphrase: SECRET_PASS } });
    expect(u.status).toBe(200);
    expect(await json(u)).toMatchObject({ failedAttempts: 0, vault: { mode: "passphrase" } });
    expect(calls).toEqual([{ op: "unlock", args: [SECRET_PASS] }]);
  });

  it("口令错 403 wrong_passphrase；还要等 429 busy 带 retryAfterMs 和 Retry-After；正在算 429；已经解锁 409", async () => {
    const { h, state } = await rig("locked");
    const unlock = () => h.request("POST", `${API}/vault/unlock`, { body: { passphrase: SECRET_PASS } });
    state.fail = new WrongPassphraseError({ failedAttempts: 4, retryAfterMs: 2000 });
    const wrong = await unlock();
    expect(wrong.status).toBe(403);
    expect(await json(wrong)).toMatchObject({ error: { code: "wrong_passphrase", details: { failedAttempts: 4, retryAfterMs: 2000 } } });
    state.fail = new RetryLaterError(1500, 4);
    const later = await unlock();
    expect(later.status).toBe(429);
    expect(later.headers.get("Retry-After")).toBe("2");
    expect(await json(later)).toMatchObject({ error: { code: "busy", details: { retryAfterMs: 1500, failedAttempts: 4 } } });
    state.fail = new VaultBusyError("正在核对口令，稍后再试", "busy");
    const busy = await unlock();
    expect(busy.status).toBe(429);
    expect(busy.headers.get("Retry-After")).toBeNull();
    state.fail = new VaultStateError("conflict", "密钥库已经解锁");
    expect((await unlock()).status).toBe(409);
    state.fail = new VaultLockedError();
    expect((await unlock()).status).toBe(423);
  });

  it("请求体格式不对 400：只报字段，不带口令；多余的字段也拒绝；日志里没有口令", async () => {
    const { h, g, calls } = await rig("locked");
    const bad = [
      { passphrase: 12345 },
      {},
      { passphrase: SECRET_PASS, extra: SECRET_PASS },
    ];
    for (const body of bad) {
      const res = await h.request("POST", `${API}/vault/unlock`, { body });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(SECRET_PASS);
    }
    const notJson = await h.request("POST", `${API}/vault/unlock`, { body: `{"passphrase":"${SECRET_PASS}"` });
    expect(notJson.status).toBe(400);
    expect(await notJson.text()).not.toContain(SECRET_PASS);
    expect(calls).toHaveLength(0);
    // 重置选了口令模式却没给新口令
    expect((await h.request("POST", `${API}/vault/reset`, { body: { confirmText: "放弃 2 个密钥", mode: "passphrase" } })).status).toBe(400);
    // 默认 → 口令要 acknowledgeLoss: true（切换先看关口，所以先打开）
    g.gate = "open";
    expect((await h.request("POST", `${API}/vault/passphrase`, { body: { passphrase: SECRET_PASS, acknowledgeLoss: false } })).status).toBe(400);
    expect(JSON.stringify(h.logs)).not.toContain(SECRET_PASS);
  });

  it("重置：把确认文字、模式、新口令交给密钥库；锁定时也能做（关口不挡）", async () => {
    const { h, calls } = await rig("locked");
    const res = await h.request("POST", `${API}/vault/reset`, { body: { confirmText: "放弃 2 个密钥", mode: "passphrase", passphrase: SECRET_PASS } });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ keyId: "k2", deleted: ["A", "B"] });
    expect(calls).toEqual([{ op: "reset", args: [{ confirmText: "放弃 2 个密钥", mode: "passphrase", passphrase: SECRET_PASS }] }]);
  });

  it("切换的四个接口：关口开着时交给密钥库；锁定、等确认搬家 423，维护中 503，都不调密钥库", async () => {
    const { h, g, calls } = await rig("open");
    const ops: [string, string, unknown, Call][] = [
      ["POST", "/vault/passphrase", { passphrase: SECRET_PASS, acknowledgeLoss: true }, { op: "enablePassphrase", args: [SECRET_PASS] }],
      ["PUT", "/vault/passphrase", { current: SECRET_PASS, next: "another passphrase" }, { op: "changePassphrase", args: [SECRET_PASS, "another passphrase"] }],
      ["POST", "/vault/passphrase/disable", { current: SECRET_PASS }, { op: "disablePassphrase", args: [SECRET_PASS] }],
      ["POST", "/vault/rotate", {}, { op: "rotate", args: [undefined] }],
      ["POST", "/vault/rotate", { current: SECRET_PASS }, { op: "rotate", args: [SECRET_PASS] }],
    ];
    for (const [method, path, body, call] of ops) {
      calls.length = 0;
      const res = await h.request(method, `${API}${path}`, { body });
      expect(res.status, path).toBe(200);
      expect((await json(res)).vault).toEqual(INFO);
      expect(calls).toEqual([call]);
    }
    calls.length = 0;
    for (const [gate, status, code] of [["locked", 423, "locked"], ["confirm_move", 423, "confirm_move"], ["maintenance", 503, "maintenance"]] as const) {
      g.gate = gate;
      for (const [method, path, body] of ops) {
        const res = await h.request(method, `${API}${path}`, { body });
        expect(res.status, `${gate} ${path}`).toBe(status);
        expect(await json(res)).toMatchObject({ error: { code } });
      }
    }
    expect(calls).toHaveLength(0);
  });

  it("切换途中再切换 409；口令错 403；口令不合要求 400", async () => {
    const { h, state } = await rig("open");
    state.fail = new VaultBusyError("密钥库正在切换，稍后再试");
    expect((await h.request("POST", `${API}/vault/rotate`, { body: {} })).status).toBe(409);
    state.fail = new WrongPassphraseError({ failedAttempts: 1, retryAfterMs: 0 });
    expect((await h.request("PUT", `${API}/vault/passphrase`, { body: { current: "x", next: SECRET_PASS } })).status).toBe(403);
    state.fail = new VaultStateError("bad_request", "口令至少 12 个字符");
    const res = await h.request("POST", `${API}/vault/passphrase`, { body: { passphrase: "short", acknowledgeLoss: true } });
    expect(res.status).toBe(400);
  });

  it("令牌一律 403 web_only（管理档也不行）", async () => {
    const { h, calls } = await rig("open");
    const { token } = await h.activeToken("admin");
    for (const [method, path, body] of [
      ["GET", "/vault", undefined],
      ["POST", "/vault/unlock", { passphrase: SECRET_PASS }],
      ["POST", "/vault/reset", { confirmText: "放弃 2 个密钥", mode: "default" }],
      ["POST", "/vault/rotate", {}],
      ["PUT", "/vault/passphrase", { current: SECRET_PASS, next: SECRET_PASS }],
    ] as const) {
      const res = await h.bearer(method, `${API}${path}`, token, body === undefined ? {} : { body });
      expect(res.status, path).toBe(403);
      expect(await json(res)).toMatchObject({ error: { code: "web_only" } });
    }
    expect(calls).toHaveLength(0);
  });

  it("没有网页会话 401；不带 Origin 的 POST 被挡", async () => {
    const { h, calls } = await rig("locked");
    expect((await h.request("GET", `${API}/vault`, { cookie: null })).status).toBe(401);
    expect((await h.request("POST", `${API}/vault/unlock`, { body: { passphrase: SECRET_PASS }, origin: null })).status).toBe(403);
    expect((await h.request("POST", `${API}/vault/unlock`, { body: { passphrase: SECRET_PASS }, origin: "http://evil.example" })).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("OpenAPI：七个接口都在，口令字段标 format: password", () => {
    const doc = buildOpenApiDocument() as { paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: { properties: Record<string, { format?: string }> } }> } }>> };
    const schemaOf = (path: string, method: string) => doc.paths[path]?.[method]?.requestBody?.content["application/json"]?.schema;
    expect(doc.paths["/vault"]?.get).toBeDefined();
    expect(schemaOf("/vault/unlock", "post")?.properties.passphrase?.format).toBe("password");
    expect(schemaOf("/vault/reset", "post")?.properties.passphrase?.format).toBe("password");
    expect(schemaOf("/vault/passphrase", "post")?.properties.passphrase?.format).toBe("password");
    expect(schemaOf("/vault/passphrase", "put")?.properties.current?.format).toBe("password");
    expect(schemaOf("/vault/passphrase", "put")?.properties.next?.format).toBe("password");
    expect(schemaOf("/vault/passphrase/disable", "post")?.properties.current?.format).toBe("password");
    expect(schemaOf("/vault/rotate", "post")?.properties.current?.format).toBe("password");
  });
});
