// SPDX-License-Identifier: GPL-3.0-or-later
// 离线完整链路：真实总线/投影/执行器/MCP，Claude与Codex均为假驱动。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, CODEX_CAPABILITIES, type Workflow } from "@opendots/contracts";
import type { Scenario } from "../src/index.ts";
import { claudeScenario, enableClaude, untilAll } from "./m4-claude-helpers.ts";

let scenario: Scenario | null = null;
afterEach(async () => { await scenario?.close(); scenario = null; });

// 这条走完整条设计→实现→咨询→续做→验收链路，活是真的多：约 90 次平台 git 命令（每次都在自己的 systemd scope 里跑，
// 一次约 0.1 秒）、5 个 Agent 受管进程、几百次 synchronous=FULL 的 SQLite 提交（每次 fsync）。单独跑约 18–24 秒，
// 几份同时跑时 27–40 秒，整套一起跑时会超过全局的 30 秒。时间都花在这些真实的子进程和落盘上，没有在等计时器或者卡住，
// 所以单独给 120 秒（8217387 之前的 22b89fa 上子进程的数目和耗时完全一样，不是新改动拖慢的）。
const FULL_CHAIN_TIMEOUT_MS = 120_000;

test("批准后只派一次设计、捕获长报告全文，Codex接收确切设计；重复操作不重派", async () => {
  const marker = "交接末尾必须保留的验收条件";
  const design = "# 项目设计\n\n" + "基于真实项目文件制定方案，先确认接口和验收。\n".repeat(500) + marker;
  const inputs: string[] = [];
  const made = await claudeScenario({
    script: async (session, turn) => {
      await session.submitReport({status:"done",summary:turn.text.includes("阶段：consultation") ? "# 设计答复\n保持接口兼容，新增行为加验收。" : design,changes:"未修改文件"});
      session.endTurn("completed");
    },
    scenario: {
      dots:[{name:"开发",charter:"协调项目开发",workflowPolicy:"ask_before_design_build"}],
      script: async (session, turn) => {
        inputs.push(turn.text);
        writeFileSync(join(session.input.cwd,"feature.txt"),"implemented\n");
        await session.submitReport({status:"done",summary:"已按固定版本设计完成实现（假驱动）",changes:"未修改文件"});
        session.endTurn("completed");
      },
    },
  });
  scenario = made.sc;
  const { sc, fake } = made;
  await enableClaude(sc, fake);
  const rt = sc.get("agentRuntimes", CODEX_RUNTIME_ID);
  await sc.run("runtime", {type:"runtime.probe_result",payload:{runtimeId:rt.id,status:{...rt.status,state:"ready",version:"offline-test",capabilities:CODEX_CAPABILITIES,models:["gpt-test"],probedAt:new Date().toISOString()}}});
  const session = sc.get("dotSessions",sc.get("dots",sc.dotId).currentSessionId!);
  expect(session.toolsetVersion).toBe(8);
  expect(session.skillSnapshot.map(x=>x.skillId)).toContain("claude-design-codex-build");
  expect(await sc.dotTool("skill_read",{skillId:"model-routing"})).toBeTruthy();
  const {workOrderId} = await sc.dotTool<{workOrderId:string}>("work_order_open",{title:"新增跨模块功能",description:"需要先明确接口设计再实现"});
  const {workspaceId} = await sc.dotTool<{workspaceId:string}>("workspace_request",{projectId:sc.projectId,kind:"worktree",shortName:"skills-flow"});
  expect(sc.get("workspaces",workspaceId).status).toBe("ready");
  const proposal = {workOrderId,workspaceId,dedupeKey:"design-build",plan:{title:"先设计后实现",rationale:"需要调查现有接口",design:{runtimeId:CLAUDE_RUNTIME_ID,model:"sonnet",preset:"read_only",network:false},implementation:{runtimeId:CODEX_RUNTIME_ID,model:"gpt-test",preset:"workspace_write",network:false},limits:{maxConsultations:2,maxDesignTurns:2,maxImplementationTurns:3,budgetUsd:null},changeScope:["feature.txt"],baseCommit:null}};
  await sc.dotTool("workflow_propose",proposal);
  let wf = sc.find("workflows",{workOrderId})[0]!;
  expect(wf.state).toBe("awaiting_approval");
  expect(fake.sessions).toHaveLength(0); expect(sc.codex.sessions).toHaveLength(0);
  const approval = sc.get("requests",wf.approvalRequestId!);
  expect(approval.kind).toBe("workflow_approval");
  const premature = await sc.dotTool("workflow_advance",{workflowId:wf.id,action:"start_design",operationKey:"too-early"});
  expect(JSON.stringify(premature)).toMatch(/批准|授权/);
  expect(fake.sessions).toHaveLength(0);
  await sc.run("user",{type:"request.respond",payload:{requestId:approval.id,by:"user",optionId:"approve"}});
  await sc.dotTool("workflow_propose",proposal);
  expect(sc.find("workflows",{workOrderId})).toHaveLength(1);
  expect(sc.find("requests",{kind:"workflow_approval"})).toHaveLength(1);
  const advance = async (action:"start_design"|"start_implementation"|"resume_implementation"|"verify"|"complete",key:string) => sc.dotTool("workflow_advance",{workflowId:wf.id,action,operationKey:key});
  await advance("start_design","design-1");
  await untilAll(sc,fake,"设计全文被平台捕获",()=>sc.get("workflows",wf.id).state==="design_ready");
  wf = sc.get("workflows",wf.id);
  const artifact = sc.get("workflowArtifacts",wf.designArtifactId!);
  expect(artifact.body).toContain(marker);
  expect(artifact.body.length).toBeGreaterThan(8000);
  expect(wf.designTurnsUsed).toBe(1);
  await advance("start_design","design-1");
  await advance("start_implementation","implement-1");
  await untilAll(sc,fake,"实现收到设计并完成汇报",()=>sc.find("workflowArtifacts",{workflowId:wf.id,kind:"implementation_report"}).length===1);
  expect(sc.codex.sessions).toHaveLength(1);
  expect(inputs).toHaveLength(1);
  const joined = inputs.join("\n");
  expect(joined).toContain(artifact.contentHash);
  const path = joined.match(/(?:[A-Za-z]:)?[/\\][^\n"<>]*workflow-inputs[^\n"<>]*design\.md/)?.[0]?.trim();
  expect(path, joined).toBeTruthy();
  expect(existsSync(path!)).toBe(true);
  expect(readFileSync(path!,"utf8")).toContain(marker);
  await advance("start_implementation","implement-1");
  expect(sc.codex.sessions).toHaveLength(1); expect(inputs).toHaveLength(1);
  expect((sc.get("workflows",wf.id) as Workflow).implementationTurnsUsed).toBe(1);
  await sc.dotTool("workflow_advance",{workflowId:wf.id,action:"consult",operationKey:"consult-1",question:"如何保持旧接口兼容？请基于实现检查点回答。"});
  await untilAll(sc,fake,"咨询补充被保存",()=>sc.find("workflowArtifacts",{workflowId:wf.id,kind:"consultation"}).length===1);
  const consultation = sc.find("workflowArtifacts",{workflowId:wf.id,kind:"consultation"})[0]!;
  expect(consultation.parentArtifactId).toBe(artifact.id);
  expect(consultation.baseCommit).toBeTruthy();
  await advance("resume_implementation","implement-2");
  await untilAll(sc,fake,"带原设计与咨询链继续实现",()=>sc.get("workflows",wf.id).activeOperationId===null && sc.get("workflows",wf.id).state==="implementing" && sc.find("workflowArtifacts",{workflowId:wf.id,kind:"implementation_report"}).length===2);
  expect(inputs).toHaveLength(2);
  expect(inputs[1]).toContain(artifact.contentHash);
  expect(inputs[1]).toContain(consultation.contentHash);
  await advance("verify","verify-1");
  await untilAll(sc,fake,"验收阶段收尾",()=>sc.get("workflows",wf.id).activeOperationId===null && sc.get("workflows",wf.id).state==="verifying");
  await advance("complete","complete-1");
  expect(sc.get("workflows",wf.id).state).toBe("completed");
  expect(sc.get("workflows",wf.id).consultationsUsed).toBe(1);
}, FULL_CHAIN_TIMEOUT_MS);
