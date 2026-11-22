// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import {
  COMMAND_ROUTES, CommandBody, ChiefDotTools, SpecialistDotTools, ModelPricing,
  WorkflowPlan, WorkOrderExecutionPolicy, TOOLSET_VERSION, effectQueueKey,
} from "../src/index.ts";

describe("平台 Skill 与协作契约", () => {
  it("V7 两种 Dot 角色保留只读与派发的权限边界", () => {
    expect(TOOLSET_VERSION).toBe(7);
    for (const tools of [ChiefDotTools, SpecialistDotTools]) {
      expect(tools.skill_list).toBeDefined(); expect(tools.skill_read).toBeDefined();
      expect(tools.model_candidates).toBeDefined(); expect(tools.workflow_read).toBeDefined();
    }
    expect("workflow_advance" in ChiefDotTools).toBe(false);
    expect("agent_spawn" in ChiefDotTools).toBe(false);
  });

  it("工作流必须指定确切模型，操作必须携带稳定操作键，旧任务策略默认关闭", () => {
    const binding = {runtimeId:"rt",model:"model",preset:"read_only",network:false};
    const plan = {title:"设计后实现",rationale:"需要确认跨模块设计",design:binding,implementation:binding,limits:{}};
    expect(WorkflowPlan.parse(plan).limits).toEqual({maxConsultations:2,maxImplementationTurns:5,maxDesignTurns:2,budgetUsd:null});
    expect(WorkflowPlan.safeParse({...plan,design:{...binding,model:""}}).success).toBe(false);
    expect(CommandBody.safeParse({type:"workflow.advance",payload:{dotId:"d",workflowId:"w",action:"start_design"}}).success).toBe(false);
    expect(WorkOrderExecutionPolicy.parse({}).mode).toBe("off");
  });

  it("导入、资料编辑及工作流控制只接受网页会话，捕获按工作流串行", () => {
    for(const command of ["skill.install","skill.set_enabled","model_profile.upsert","model_profile.delete","workflow.propose","workflow.advance","workflow.cancel"]) {
      expect(COMMAND_ROUTES.find(r=>r.command===command)?.tokenScope,command).toBe("web");
    }
    expect(effectQueueKey({type:"workflow.capture_artifact",payload:{workflowId:"wf",revision:1,operationId:"op",agentId:"ag",turnId:"turn",kind:"design"}},"effect")).toBe("workflow:wf");
  });

  it("未知价格保留 null，条件价保留阈值与有效期", () => {
    const p = ModelPricing.parse({inputPerM:null,outputPerM:null,sourceKind:"community_observation",sourceUrl:null,checkedAt:"2026-11-22",expiresAt:"2026-11-30",conditions:[{description:"超过100K",contextTokensGt:100_000,inputPerM:.5,outputPerM:2.5}]});
    expect(p.inputPerM).toBeNull(); expect(p.outputPerM).toBeNull();
    expect(p.conditions[0]?.contextTokensGt).toBe(100_000);
  });
});
