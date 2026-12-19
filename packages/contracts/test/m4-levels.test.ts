// SPDX-License-Identifier: GPL-3.0-or-later
// 统一档位的对应（m4-spec 3.2、3.4、3.5、3.7）：条目种类 × 档位 × 联网开关，逐格对照 spec 的表。
import { describe, expect, it } from "vitest";
import {
  CLAUDE_RUNTIME_ID,
  CODEX_RUNTIME_ID,
  DEEPSEEK_HARNESS_RUNTIME_ID,
  downgradeLevel,
  effectiveNetwork,
  enforcement,
  enforcementText,
  levelsText,
  needsSpawnApproval,
  spawnApprovalReason,
  supportedLevels,
  type AgentPreset,
  type Enforcement,
  type LevelRuntime,
  type RuntimeLaunch,
} from "../src/index.ts";

const LEVELS: AgentPreset[] = ["read_only", "ask", "workspace_write", "full_access"];

function launch(levels: RuntimeLaunch["levels"] = {}): RuntimeLaunch {
  return { command: "agent", args: [], env: {}, secretEnv: {}, registryId: null, registryVersion: null, levels };
}
const lv = { modeId: null, env: {}, args: [] };

const codex: LevelRuntime = { id: CODEX_RUNTIME_ID, kind: "codex", launch: null };
const claude: LevelRuntime = { id: CLAUDE_RUNTIME_ID, kind: "claude", launch: null };
const claude2: LevelRuntime = { id: "rt_0190", kind: "claude", launch: null };
const dsh: LevelRuntime = { id: DEEPSEEK_HARNESS_RUNTIME_ID, kind: "acp", launch: launch() };
/** 你加的 ACP 条目，命令也是 dsh：仍按其他 ACP 算（3.7）。 */
const acpPlain: LevelRuntime = { id: "rt_0191", kind: "acp", launch: launch() };
const acpNoLaunch: LevelRuntime = { id: "rt_0192", kind: "acp", launch: null };
const acpRoWw: LevelRuntime = { id: "rt_0193", kind: "acp", launch: launch({ read_only: lv, workspace_write: { ...lv, modeId: "edit" } }) };
const acpAsk: LevelRuntime = { id: "rt_0194", kind: "acp", launch: launch({ ask: { ...lv, modeId: "ask" } }) };

describe("supportedLevels（3.2、3.7）", () => {
  it("Windows 内置沙箱公布三个隔离档位，外置 Agent 保持原有档位", () => {
    const status = { sandbox: { mode: "windows_mxc" as const, available: true, reason: null } };
    expect(supportedLevels({ id: "builtin", kind: "builtin", launch: null, status })).toEqual(["read_only", "ask", "workspace_write"]);
    expect(supportedLevels({ ...claude, status })).toEqual(LEVELS);
    expect(supportedLevels({ ...codex, status })).toEqual(["read_only", "workspace_write", "full_access"]);
  });
  it.each([
    ["codex", codex, ["read_only", "workspace_write", "full_access"]],
    ["claude", claude, LEVELS],
    ["你加的 claude", claude2, LEVELS],
    ["dsh", dsh, ["read_only", "workspace_write", "full_access"]],
    ["其他 ACP，没填档位", acpPlain, ["full_access"]],
    ["其他 ACP，没有 launch", acpNoLaunch, ["full_access"]],
    ["其他 ACP，填了只读和工作区可写", acpRoWw, ["read_only", "workspace_write", "full_access"]],
    ["其他 ACP，填了每步审批", acpAsk, ["ask", "full_access"]],
  ] as const)("%s", (_n, rt, want) => {
    expect(supportedLevels(rt)).toEqual(want);
  });
});

describe("downgradeLevel（3.4）", () => {
  it("支持的照用", () => {
    for (const l of LEVELS) expect(downgradeLevel(LEVELS, l)).toBe(l);
  });
  it("不支持的降到更严的最宽一档", () => {
    expect(downgradeLevel(["read_only", "workspace_write", "full_access"], "ask")).toBe("read_only");
    expect(downgradeLevel(["read_only", "full_access"], "workspace_write")).toBe("read_only");
    expect(downgradeLevel(["read_only", "ask", "full_access"], "workspace_write")).toBe("ask");
  });
  it("没有更严的就拒绝，从不往宽里降", () => {
    expect(downgradeLevel(["full_access"], "read_only")).toBeNull();
    expect(downgradeLevel(["full_access"], "ask")).toBeNull();
    expect(downgradeLevel(["full_access"], "workspace_write")).toBeNull();
    expect(downgradeLevel(["ask", "full_access"], "read_only")).toBeNull();
    expect(downgradeLevel([], "full_access")).toBeNull();
  });
  it("每个条目、每一档：结果要么是 null，要么不比请求的宽、而且是支持的", () => {
    const rank = { read_only: 0, ask: 1, workspace_write: 2, full_access: 3 } as const;
    for (const rt of [codex, claude, dsh, acpPlain, acpRoWw, acpAsk]) {
      const s = supportedLevels(rt);
      for (const l of LEVELS) {
        const got = downgradeLevel(s, l);
        if (got === null) continue;
        expect(s).toContain(got);
        expect(rank[got]).toBeLessThanOrEqual(rank[l]);
      }
    }
  });
});

/** spec 3.2 第二张表，照抄成期望值。level 是实际的档位（Codex、dsh 的 ask 按降成的只读）。 */
function expected(kind: "codex" | "claude" | "dsh" | "acp", level: AgentPreset, network: boolean): Enforcement {
  if (level === "full_access") return { writes: "none", network: "open", denyRead: "no" };
  switch (kind) {
    case "codex":
      return { writes: "os", network: network ? "open" : "blocked", denyRead: "yes" };
    case "claude":
      return { writes: "rules", network: network ? "open" : "web_tools_only", denyRead: "partial" };
    case "dsh":
      return { writes: "os", network: "open", denyRead: "no" };
    case "acp":
      return { writes: "rules", network: "open", denyRead: "no" };
  }
}

const KINDS = [
  ["codex", codex],
  ["claude", claude],
  ["claude", claude2],
  ["dsh", dsh],
  ["acp", acpPlain],
  ["acp", acpNoLaunch],
  ["acp", acpRoWw],
  ["acp", acpAsk],
] as const;

describe("enforcement、effectiveNetwork、needsSpawnApproval（3.2、3.4、3.5）：种类 × 档位 × 联网", () => {
  for (const [kind, rt] of KINDS) {
    for (const level of LEVELS) {
      for (const network of [false, true]) {
        it(`${rt.id} ${level} 联网=${network}`, () => {
          const want = expected(kind, level, network);
          expect(enforcement(rt, level, network)).toEqual(want);
          // 联网开关打开，或者这一档关不住网，就是 true（3.4）。
          expect(effectiveNetwork(rt, level, network)).toBe(network || want.network !== "blocked");
          if (network) expect(effectiveNetwork(rt, level, network)).toBe(true);
          // 只有 Codex 的只读、工作区可写（含降成只读的每步审批），联网关着时不用批准（3.5）。
          const free = kind === "codex" && level !== "full_access" && !network;
          expect(needsSpawnApproval(rt, level, network)).toBe(!free);
          expect(spawnApprovalReason(rt, "x", level, network) === null).toBe(free);
        });
      }
    }
  }

  it("关不住网的组合 effectiveNetwork 一定是 true（第 15 节第 5 条）", () => {
    for (const [, rt] of KINDS) {
      for (const level of LEVELS) {
        const e = enforcement(rt, level, false);
        if (e.network !== "blocked") expect(effectiveNetwork(rt, level, false)).toBe(true);
      }
    }
    expect(effectiveNetwork(claude, "read_only", false)).toBe(true);
    expect(effectiveNetwork(dsh, "read_only", false)).toBe(true);
    expect(effectiveNetwork(codex, "workspace_write", false)).toBe(false);
  });
});

describe("给人看的文字", () => {
  it("批准的理由写出条目和原因（3.5）", () => {
    expect(spawnApprovalReason(dsh, "deepseek-harness", "read_only", false)).toBe("deepseek-harness 关不住网，也挡不住读文件");
    expect(spawnApprovalReason(claude, "claude", "workspace_write", false)).toBe("claude 命令联网挡不住，也拒绝读取只拦得住一部分");
    expect(spawnApprovalReason(codex, "codex", "workspace_write", true)).toBe("codex 联网开关打开");
    expect(spawnApprovalReason(codex, "codex", "full_access", false)).toBe("codex 完全访问能读写你所有的文件");
    expect(spawnApprovalReason(codex, "codex", "read_only", false)).toBeNull();
  });
  it("约束强度一句话", () => {
    expect(enforcementText(codex, enforcement(codex, "read_only", false))).toBe("写的范围有系统沙箱，断网，能拒绝读取");
    expect(enforcementText(claude, enforcement(claude, "ask", false))).toBe(
      "写的范围靠 Claude 自己的权限规则，没有系统隔离，断网只挡得住网页工具，命令能联网，拒绝读取只拦得住一部分",
    );
    expect(enforcementText(acpRoWw, enforcement(acpRoWw, "read_only", false))).toBe("写的范围由智能体自己实现，OpenDots 没验证，能联网，挡不住读文件");
    expect(enforcementText(dsh, enforcement(dsh, "full_access", false))).toBe("写不受限，能联网，挡不住读文件");
  });
  it("档位一行（8.2）", () => {
    expect(levelsText(codex)).toBe("只读、每步审批（降为只读）、工作区可写、完全访问");
    expect(levelsText(claude)).toBe("只读、每步审批、工作区可写、完全访问");
    expect(levelsText(acpPlain)).toBe("只读（不支持）、每步审批（不支持）、工作区可写（不支持）、完全访问");
    expect(levelsText(acpAsk)).toBe("只读（不支持）、每步审批、工作区可写（降为每步审批）、完全访问");
  });
});
