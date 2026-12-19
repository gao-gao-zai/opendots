// SPDX-License-Identifier: GPL-3.0-or-later
import { ANTIGRAVITY_RUNTIME_ID, antigravityCapabilities, type CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { ensureBuiltin, putSecret } from "./m4-a-helpers.ts";
import { boot, setup, spawn } from "./regress/helpers.ts";

describe("antigravity builtin runtime & approval handling", () => {
  it("ensures rt:antigravity builtin defaults, auth switching, and vault secret rules", () => {
    const { s } = setup();
    ensureBuiltin(s);

    const rt = s.get("agentRuntimes", ANTIGRAVITY_RUNTIME_ID)!;
    expect(rt).toMatchObject({
      id: ANTIGRAVITY_RUNTIME_ID,
      kind: "antigravity",
      name: "antigravity",
      source: "builtin",
      enabled: false,
      accountId: "acc:antigravity",
      antigravity: { auth: "oauth", executable: null, configDir: null, sandbox: true },
      modelApi: null,
      status: {
        state: "unknown",
        supportedLevels: ["read_only", "ask", "workspace_write", "full_access"],
      },
    });

    // Switching to api_key auto-populates GEMINI_MODEL_API and requires secret before enabling
    s.run("user", {
      type: "runtime.update",
      payload: { runtimeId: ANTIGRAVITY_RUNTIME_ID, antigravity: { auth: "api_key", executable: null, configDir: null, sandbox: true } },
    });
    expect(s.get("agentRuntimes", ANTIGRAVITY_RUNTIME_ID)?.modelApi).toMatchObject({
      upstreamUrl: "https://generativelanguage.googleapis.com",
      useProxy: true,
    });

    expect(() =>
      s.run("user", { type: "runtime.update", payload: { runtimeId: ANTIGRAVITY_RUNTIME_ID, enabled: true } }),
    ).toThrow(/还没选密钥/);

    putSecret(s, "GEMINI_KEY");
    s.run("user", {
      type: "runtime.update",
      payload: {
        runtimeId: ANTIGRAVITY_RUNTIME_ID,
        enabled: true,
        modelApi: { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: "GEMINI_KEY", useProxy: true },
      },
    });
    expect(s.get("agentRuntimes", ANTIGRAVITY_RUNTIME_ID)?.enabled).toBe(true);
  });

  it("blocks antigravity as a Dot brain in v1 and allows single-use antigravity/tool_approval in ask mode", () => {
    const { s, dotId, rootWs } = setup();
    ensureBuiltin(s);
    s.run("user", {
      type: "runtime.update",
      payload: { runtimeId: ANTIGRAVITY_RUNTIME_ID, enabled: true },
    });

    expect(() =>
      s.run("user", {
        type: "dot.update",
        payload: {
          dotId,
          brain: { kind: "codex", runtimeId: ANTIGRAVITY_RUNTIME_ID, model: null } as never,
        },
      } as CommandBodyInput),
    ).toThrow(/Antigravity|codex/);

    s.run("runtime", {
      type: "runtime.probe_result",
      payload: {
        runtimeId: ANTIGRAVITY_RUNTIME_ID,
        status: {
          state: "ready",
          version: "1.5.25",
          versionMessage: null,
          models: ["gemini-4-neon"],
          efforts: [],
          supportedLevels: ["read_only", "ask", "workspace_write", "full_access"],
          capabilities: antigravityCapabilities(),
          message: null,
          probedAt: null,
          antigravitySandbox: { mode: "none", available: false, lastTestedAt: null, exitCode: -1073741502, message: "0xC0000142" },
        },
      },
    });

    const spawned = spawn(s, dotId, rootWs, {
      runtimeId: ANTIGRAVITY_RUNTIME_ID,
      title: "Antigravity task",
      preset: "ask",
      network: false,
    });
    if (spawned.approvalRequestId) {
      s.run("user", {
        type: "request.respond",
        payload: { requestId: spawned.approvalRequestId, by: "user", optionId: "approve", text: null },
      });
    }
    const ag = boot(s, spawned.agentId);
    expect(ag.driver).toBe("antigravity");
    expect(ag.stateDir).toBeTruthy();

    s.ingest(ag.id, {
      type: "request.updated",
      turnId: ag.currentTurnId,
      request: {
        id: "req:antigravity:ag:1:perm1",
        kind: "agent_approval",
        status: "pending",
        nativeMethod: "antigravity/tool_approval",
        nativeParams: { options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] },
        title: "Run echo",
        body: "Run echo",
        hasFullText: true,
        isBlocking: true,
        options: [{ id: "allow_once", label: "Allow once" }, { id: "reject_once", label: "Reject once" }],
        itemNativeId: null,
        grantsNetwork: false,
      },
    });

    const reqId = s.state.find("requests", { agentId: ag.id, status: "pending" })[0]!.id;
    s.run("user", {
      type: "request.respond",
      payload: { requestId: reqId, by: "user", optionId: "allow_once", text: null },
    });
    expect(s.get("requests", reqId)?.status).toBe("answered");
  });
});
