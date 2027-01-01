// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { dot } from "../../test/fixtures.ts";
import { ssr } from "../../test/ssr.ts";
import { GoalComposer } from "./GoalComposer.tsx";
import { RestrictedDialogue } from "./RestrictedDialogue.tsx";
import { dialogueDraftKey, dialogueKey, dialogueOrigin, type DialoguePage } from "./dialogue.ts";
const owner = dot();
const noop = () => {};
const page:DialoguePage = { items:[],model:{available:true,revision:"model-1",confirmationRequired:true} };
describe("S1 ordinary dialogue",()=>{
  it("shows one send entry without a task mode or task selector",()=>{
    const render=ssr(qc=>qc.setQueryData(dialogueKey(owner),page));
    const html=render(<GoalComposer dot={owner} disabledReason={null} reference={null} onReferenceChange={noop}/>);
    expect(html).toContain("想聊什么，或者需要我做什么？");
    expect(html).toContain("发送会消耗当前 API 大脑用量");
    expect(html).toContain("附加资料或上下文");
    expect(html).not.toContain("可能产生模型费用");
    expect(html).not.toContain("继续原任务");
    expect(html).not.toContain("搜索受管任务");
    expect(html).not.toContain("goal-picker-toggle");
  });
  it("isolates drafts by dot, session, generation, reference and task revision",()=>{
    const plain=dialogueDraftKey(owner);
    expect(dialogueDraftKey({...owner,id:"other"})).not.toBe(plain);
    expect(dialogueDraftKey({...owner,currentSessionId:"other"})).not.toBe(plain);
    expect(dialogueDraftKey({...owner,contextGeneration:(owner.contextGeneration??1)+1})).not.toBe(plain);
    const reference={kind:"work_order" as const,id:"wo_1",revision:1};
    expect(dialogueDraftKey(owner,reference)).not.toBe(plain);
    expect(dialogueDraftKey(owner,{...reference,revision:2})).not.toBe(dialogueDraftKey(owner,reference));
    expect(dialogueOrigin({...owner,currentSessionId:null})).toEqual({sessionId:null,contextGeneration:owner.contextGeneration??1});
  });
  it("displays a removable source label and time without importing its text into the draft",()=>{
    const render=ssr(qc=>qc.setQueryData(dialogueKey(owner),page));
    const html=render(<GoalComposer dot={owner} disabledReason={null} reference={{reference:{kind:"reply",id:"answer-1"},title:"原结果",updatedAt:1}} onReferenceChange={noop}/>);
    expect(html).toContain("移除引用，恢复普通草稿");
    expect(html).toContain("更新于");
    expect(html).not.toMatch(/<textarea[^>]*>原结果/);
  });
  it("lets queued messages be withdrawn and keeps active and cancelled states distinct",()=>{
    const queued={id:"one",text:"排队的问题",state:"queued" as const,createdAt:1,updatedAt:1};
    const render=ssr(qc=>qc.setQueryData(dialogueKey(owner),{...page,items:[queued,{...queued,id:"two",state:"answering"},{...queued,id:"three",state:"cancelled"}]}));
    const html=render(<RestrictedDialogue dot={owner} onReference={noop}/>);
    expect(html.match(/撤回这条消息/g)).toHaveLength(1);
    expect(html).toContain("正在回答");
    expect(html).toContain("已撤回，未开始回答");
  });
  it("preserves an unavailable-model reason and local explanation without a task prerequisite",()=>{
    const render=ssr(qc=>qc.setQueryData(dialogueKey(owner),{...page,model:{...page.model,available:false,reason:"这个大脑无法隔离工具"}}));
    const html=render(<GoalComposer dot={owner} disabledReason={null} reference={null} onReferenceChange={noop}/>);
    expect(html).toContain("这个大脑无法隔离工具");
    expect(html).toContain("本地设置帮助");
    expect(html).not.toContain("先新建目标");
  });
});
