// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  antigravityToolShape,
  evaluateAntigravityPermission,
  filterSingleUseOptions,
  parseAntigravityMcpName,
  type PermissionOptionInput,
  type PermissionPolicyContext,
} from "../src/index.ts";
import { emptyTool } from "@opendots/adapter-acp";

const STANDARD_OPTIONS: PermissionOptionInput[] = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
  { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
];

function makeCtx(overrides: Partial<PermissionPolicyContext> = {}): PermissionPolicyContext {
  return {
    preset: "workspace_write",
    network: false,
    cwd: "E:\\ws\\project",
    writeRoots: ["E:\\ws\\project"],
    denyRead: ["C:\\Users\\alice\\.gemini\\antigravity"],
    sandboxActive: false,
    reportServerName: "opendots_agent",
    configuredServers: ["opendots_agent", "custom_srv"],
    executionKind: "workspace",
    ...overrides,
  };
}

describe("antigravity MCP naming & tool shape", () => {
  it("parses single-underscore mcp_<server>_<tool> accurately even when server name contains underscore", () => {
    expect(parseAntigravityMcpName("mcp_opendots_agent_submit_report", ["opendots_agent"])).toEqual({
      server: "opendots_agent",
      name: "submit_report",
    });
    expect(parseAntigravityMcpName("mcp_custom_srv_fetch_data", ["opendots_agent", "custom_srv"])).toEqual({
      server: "custom_srv",
      name: "fetch_data",
    });
    expect(parseAntigravityMcpName("mcp__srv__tool", ["srv"])).toEqual({
      server: "srv",
      name: "tool",
    });
  });

  it("maps run_command, write_file, and mcp tools into DriverItem shapes", () => {
    const cmdShape = antigravityToolShape(
      { ...emptyTool("1"), name: "run_command", kind: "execute", rawInput: { command: "pnpm test" } },
      ["opendots_agent"],
    );
    expect(cmdShape.type).toBe("command");
    expect(cmdShape.command).toBe("pnpm test");

    const fileShape = antigravityToolShape(
      { ...emptyTool("2"), name: "write_file", kind: "edit", rawInput: { TargetFile: "/tmp/a.txt" } },
      ["opendots_agent"],
    );
    expect(fileShape.type).toBe("file_change");
    expect(fileShape.files?.[0]?.path).toBe("/tmp/a.txt");

    const mcpShape = antigravityToolShape(
      { ...emptyTool("3"), title: "mcp_opendots_agent_submit_report", kind: "other" },
      ["opendots_agent"],
    );
    expect(mcpShape.type).toBe("tool_call");
    expect(mcpShape.tool).toEqual({ server: "opendots_agent", name: "submit_report" });
  });
});

describe("antigravity deterministic permission policy", () => {
  it("auto-allows submit_report without prompting even in read_only or ask presets", () => {
    const tool = { ...emptyTool("r1"), name: "mcp_opendots_agent_submit_report", title: "mcp_opendots_agent_submit_report" };
    for (const preset of ["read_only", "ask", "workspace_write"] as const) {
      const dec = evaluateAntigravityPermission(makeCtx({ preset }), tool, STANDARD_OPTIONS);
      expect(dec).toEqual({ action: "allow", optionId: "allow_once", reason: expect.any(String) });
    }
  });

  it("strips allow_always / reject_always when building prompt options", () => {
    expect(filterSingleUseOptions(STANDARD_OPTIONS).map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
    const persistent = STANDARD_OPTIONS.filter((o) => o.kind?.endsWith("always"));
    expect(filterSingleUseOptions(persistent)).toEqual([]);
    expect(evaluateAntigravityPermission(makeCtx(), {
      ...emptyTool("cmd"), name: "run_command", kind: "execute",
    }, persistent)).toMatchObject({ action: "deny", optionId: null });
  });

  it("requires the report tool's exact name and refuses ambiguous approvals", () => {
    const forged = { ...emptyTool("r1"), name: "run_command", title: "mcp_opendots_agent_submit_report" };
    expect(evaluateAntigravityPermission(makeCtx(), forged, STANDARD_OPTIONS)).toMatchObject({ action: "prompt" });
    const real = { ...emptyTool("r2"), name: "mcp_opendots_agent_submit_report", kind: "other" };
    expect(evaluateAntigravityPermission(makeCtx({ reportServerName: null }), real, STANDARD_OPTIONS)).toMatchObject({ action: "prompt" });
  });

  it("hard-denies denyRead reads, .git writes, out-of-workspace writes, and offline web searches", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-pol-"));
    try {
      const ws = join(root, "ws");
      const secrets = join(root, "secrets");
      mkdirSync(join(ws, ".git"), { recursive: true });
      mkdirSync(secrets, { recursive: true });
      const ctx = makeCtx({ cwd: ws, writeRoots: [ws], denyRead: [secrets], network: false });

      const readSecret = evaluateAntigravityPermission(
        ctx,
        { ...emptyTool("t1"), name: "read_file", kind: "read", rawInput: { path: join(secrets, "token.json") } },
        STANDARD_OPTIONS,
      );
      expect(readSecret.action).toBe("deny");

      const writeGit = evaluateAntigravityPermission(
        ctx,
        { ...emptyTool("t2"), name: "edit_file", kind: "edit", rawInput: { path: join(ws, ".git", "config") } },
        STANDARD_OPTIONS,
      );
      expect(writeGit.action).toBe("deny");

      const writeOutside = evaluateAntigravityPermission(
        ctx,
        { ...emptyTool("t3"), name: "write_file", kind: "edit", rawInput: { Path: join(root, "outside.txt") } },
        STANDARD_OPTIONS,
      );
      expect(writeOutside.action).toBe("deny");

      const webSearch = evaluateAntigravityPermission(
        ctx,
        { ...emptyTool("t4"), name: "search_web", kind: "fetch", rawInput: { query: "hello" } },
        STANDARD_OPTIONS,
      );
      expect(webSearch.action).toBe("deny");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces read_only and prompts commands when Windows sandbox is unavailable", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-pol2-"));
    try {
      const ws = join(root, "ws");
      mkdirSync(ws, { recursive: true });

      const roWrite = evaluateAntigravityPermission(
        makeCtx({ preset: "read_only", cwd: ws, writeRoots: [ws] }),
        { ...emptyTool("w1"), name: "write_file", kind: "edit", rawInput: { path: join(ws, "a.ts") } },
        STANDARD_OPTIONS,
      );
      expect(roWrite.action).toBe("deny");

      const wsWrite = evaluateAntigravityPermission(
        makeCtx({ preset: "workspace_write", cwd: ws, writeRoots: [ws] }),
        { ...emptyTool("w2"), name: "write_file", kind: "edit", rawInput: { path: join(ws, "a.ts") } },
        STANDARD_OPTIONS,
      );
      expect(wsWrite).toMatchObject({ action: "allow", optionId: "allow_once" });

      const askWrite = evaluateAntigravityPermission(
        makeCtx({ preset: "ask", cwd: ws, writeRoots: [ws] }),
        { ...emptyTool("w3"), name: "write_file", kind: "edit", rawInput: { path: join(ws, "a.ts") } },
        STANDARD_OPTIONS,
      );
      expect(askWrite).toMatchObject({ action: "prompt", workspaceWrite: true });
      if (askWrite.action === "prompt") {
        expect(askWrite.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
      }

      const unsandboxedCmd = evaluateAntigravityPermission(
        makeCtx({ preset: "workspace_write", cwd: ws, writeRoots: [ws], sandboxActive: false }),
        { ...emptyTool("c1"), name: "run_command", kind: "execute", rawInput: { command: "echo hi" } },
        STANDARD_OPTIONS,
      );
      expect(unsandboxedCmd).toMatchObject({ action: "deny", optionId: "reject_once" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
