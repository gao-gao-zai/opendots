// SPDX-License-Identifier: GPL-3.0-or-later
import { ANTIGRAVITY_RUNTIME_ID, antigravityCapabilities, enforcement, type CommandBodyInput } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { agentMetered } from "../src/cost.ts";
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
    expect(agentMetered(s.state, { id: "oauth-agent", runtimeId: rt.id }, s.now)).toBe(false);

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
    expect(() => s.run("user", {
      type: "runtime.update",
      payload: { runtimeId: rt.id, modelApi: { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: "GEMINI_KEY", useProxy: false } },
    })).toThrow(/必须通过 OpenDots 本机代理/);
    expect(() => s.run("user", {
      type: "runtime.create",
      payload: { kind: "antigravity", source: "local", name: "agy-custom", antigravity: { auth: "api_key" },
        modelApi: { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: "GEMINI_KEY", useProxy: false } },
    })).toThrow(/必须通过 OpenDots 本机代理/);
    s.run("user", {
      type: "runtime.update",
      payload: {
        runtimeId: ANTIGRAVITY_RUNTIME_ID,
        enabled: true,
        modelApi: { upstreamUrl: "https://generativelanguage.googleapis.com", secretName: "GEMINI_KEY", useProxy: true },
      },
    });
    expect(s.get("agentRuntimes", ANTIGRAVITY_RUNTIME_ID)?.enabled).toBe(true);
    expect(agentMetered(s.state, { id: "key-agent", runtimeId: rt.id }, s.now)).toBe(true);

    s.run("user", { type: "runtime.update", payload: { runtimeId: rt.id, antigravity: { auth: "oauth" } } });
    expect(s.get("agentRuntimes", rt.id)).toMatchObject({ modelApi: null, status: { state: "unknown" } });
  });

  it("limits Antigravity to local project agents and preserves scoped single-use tool approvals", () => {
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
          capabilities: { ...antigravityCapabilities(), execution: { hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: true } },
          message: null,
          probedAt: null,
          antigravitySandbox: { mode: "os", available: true, lastTestedAt: null, exitCode: 0, message: "Legacy CLI self-test passed" },
        },
      },
    });
    const rt = s.get("agentRuntimes", ANTIGRAVITY_RUNTIME_ID)!;
    expect(enforcement(rt, "workspace_write", false).writes).toBe("rules");
    expect(() => s.run("user", {
      type: "agent.create",
      payload: { target: { kind: "host" }, runtimeId: rt.id, title: "Computer task", brief: "Read the working directory", preset: "read_only" },
    })).toThrow(/Antigravity 只支持本机项目任务/);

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

    const ask = (id: string, toolKind: string, itemNativeId: string | null = null, opendotsWorkspaceWrite = false) => s.ingest(ag.id, {
      type: "request.updated",
      turnId: ag.currentTurnId,
      request: {
        id,
        kind: "agent_approval",
        status: "pending",
        nativeMethod: "antigravity/tool_approval",
        nativeParams: { toolCall: { kind: toolKind }, opendotsWorkspaceWrite, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] },
        title: "Approve tool",
        body: "Approve tool",
        hasFullText: true,
        isBlocking: true,
        options: [{ id: "allow_once", label: "Allow once" }, { id: "reject_once", label: "Reject once" }],
        itemNativeId,
        grantsNetwork: false,
      },
    });

    const respond = (requestId: string, optionId = "allow_once") => s.run("user", {
      type: "request.respond",
      payload: { requestId, by: "user", optionId, text: null },
    });
    const command = "req:antigravity:ag:1:command";
    ask(command, "execute");
    expect(() => respond(command)).toThrow(/平台|权限|只读/);
    respond(command, "reject_once");

    const read = "req:antigravity:ag:1:read";
    ask(read, "read");
    respond(read);
    expect(s.get("requests", read)?.status).toBe("answered");

    const write = "req:antigravity:ag:1:write";
    const nativeId = "file-change-in-workspace";
    s.ingest(ag.id, {
      type: "item.updated", turnId: ag.currentTurnId,
      item: { id: "item:file-change-in-workspace", nativeId, status: "in_progress", type: "file_change", files: [{ path: "/tmp/demo/README.md", kind: "update", added: null, removed: null }],
        text: null, command: null, cwd: null, exitCode: null, output: null, requestId: null },
    });
    ask(write, "edit", nativeId, true);
    respond(write);
    expect(s.get("requests", write)?.status).toBe("answered");

    s.run("user", { type: "settings.update", payload: { patch: { approvalReview: { enabled: true, model: { provider: "faux", modelId: "reviewer" } } } } });
    const automaticallyDenied = "req:antigravity:ag:1:automatic-denial";
    ask(automaticallyDenied, "execute");
    expect(s.get("requests", automaticallyDenied)).toMatchObject({
      status: "answered", answeredBy: "auto_review", response: { optionId: "reject_once" }, autoReview: { status: "denied" },
    });
    expect(s.pending("process.terminate")).toHaveLength(0);
  });
});
