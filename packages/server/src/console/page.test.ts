// SPDX-License-Identifier: GPL-3.0-or-later
// Offline browser fixture. No backend, real device, pairing token or model.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { CSS, HTML, JS } from "./page.ts";

const fixtures = `
const sample={label:"主控",instance:"one",device:"离线页",deviceId:"dev",maxUsd:5,
  at:1000,expires:3601000,permissions:["ask","control","revise"],canPlan:false,
  targets:[{id:"fixed",label:"目标"+"x".repeat(180),ready:true,dotStatus:"idle",selectable:true,runtimes:[]}],
  orders:[{title:"测试",id:"wo",code:"ABCDEF01",revision:1,target:"fixed",budget:1,spent:0,ready:true,
    status:"working",canAsk:true,criteria:[{status:"passed",title:"检查",id:"item",evidence:"本版依据"}]}]};
const sent=[],preferences=[],receipts=[];
let disconnected=false,receiptState="accepted",slowScan=null;
window.fetch=async(path,options)=>{
  if(disconnected&&path==="/orders")throw Error("模拟主控断线");
  if(path==="/orders"){
    const page=JSON.parse(options.body);
    if(page.query==="slow"){
      slowScan=options.signal;
      return new Promise((_,reject)=>slowScan.addEventListener("abort",()=>reject(Error("cancelled")),{once:true}));
    }
    if(sample.page&&page.offset!==sample.page.offset)throw Error("错误的翻页位置");
    return Response.json(sample);
  }
  if(path==="/preference"){
    const payload=JSON.parse(options.body);preferences.push(payload);sample.preferred=payload.target;
    return Response.json({saved:true});
  }
  if(path==="/thread")return Response.json({messages:[
    {user:true,question:"AAAAAAAA",text:"先问",at:1001},
    {user:true,question:"BBBBBBBB",text:"再问",at:1002,phase:"正在生成回复"},
    {user:false,question:"AAAAAAAA",text:"答复第一问",at:1003}
  ]});
  if(path==="/act"){sent.push(JSON.parse(options.body));throw Error("模拟回执丢失")}
  if(path==="/receipt"){receipts.push(JSON.parse(options.body).id);return Response.json({state:receiptState})}
  throw Error("unexpected request");
};
window.confirm=()=>true;
`;

const exercise = `
(async()=>{
  const assert=(value,why)=>{if(!value)throw Error(why)};
  const find=label=>Array.from(document.querySelectorAll("#orders button")).find(b=>b.textContent===label);
  await sync();
  el("plainInput").value="保留这条草稿";el("search").value="slow";
  const scanning=sync();
  await new Promise(resolve=>setTimeout(resolve,550));
  assert(!el("filterBusy").hidden&&slowScan&&!slowScan.aborted,"slow filter progress");
  await el("cancelFilter").onclick();await scanning;
  assert(slowScan.aborted&&online&&el("filterBusy").hidden&&!el("search").value&&el("plainInput").value==="保留这条草稿","cancelled filter retains draft");
  el("plainInput").value="";
  sample.page={size:40,offset:0,more:true};await sync();
  assert(!el("pager").hidden&&el("prev").disabled&&!el("next").disabled,"first page buttons");
  sample.page={size:40,offset:40,more:false};await el("next").onclick();
  assert(el("next").disabled&&!el("prev").disabled&&el("count").textContent.includes("第 2 页"),"next page");
  sample.page.offset=0;await el("prev").onclick();
  assert(el("pager").hidden,"last page");
  delete sample.page;
  const details=document.querySelector("#orders details");
  details.open=true;
  const ask=find("任务问答");
  ask.focus();
  await sync();
  assert(document.activeElement===ask&&details.open,"poll discarded focus or evidence");
  const other={...sample.orders[0],id:"wo2",code:"10000000",title:"另一项",paused:true,costPending:true};
  sample.orders.unshift(other);
  await sync();
  assert(document.activeElement===ask&&details.open&&details.isConnected,"sibling insertion discarded focus or evidence");
  const visible=()=>Array.from(el("orders").children).filter(s=>!s.hidden).map(s=>s.dataset.order).join();
  el("search").value="abcdef01";el("search").oninput();
  assert(visible()==="wo"&&el("orders").innerText.includes("ABCDEF01"),"short code search");
  el("filter").value="check";el("filter").onchange();
  assert(!visible()&&!el("empty").hidden,"filter intersection");
  el("search").value="目标";el("search").oninput();
  assert(visible()==="wo2","target and accounting filter");
  other.costPending=false;
  await sync();
  assert(!visible()&&!el("empty").hidden,"stale accounting filter");
  el("filter").value="paused";el("filter").onchange();
  assert(visible()==="wo2"&&find("修改计划"),"pause filter");
  other.needsCheck=other.recoveryPending=true;
  other.criteria=[{id:"item",title:"检查",status:"passed",proofHead:"abc123"}];
  await sync();
  assert(!find("修改计划")&&!find("恢复")&&find("取消任务"),"pending recovery actions");
  assert(el("orders").textContent.includes("核验 HEAD abc123"),"missing unchanged head");
  other.closed=true;other.status="canceled";
  await sync();
  assert(!visible(),"closed task remained in paused filter");
  el("reset").click();
  assert(visible()==="wo2,wo"&&!sent.length,"reset search");
  assert(el("orders").firstElementChild.innerText.includes("版本 1 · canceled"),"pause masked final state");
  sample.orders.shift();
  await sync();
  assert(!el("orders").textContent.includes("另一项")&&details.isConnected,"stale card after revocation");
  await ask.onclick();
  const q=el("question");
  assert(document.activeElement===q,"composer focus");
  await readThread();
  assert(el("messages").innerText.includes("回复 #AAAAAAAA")&&
    el("messages").querySelectorAll("p.user")[1].nextElementSibling.innerText.includes("正在生成回复"),"reply pairing");
  q.value="中文选词";
  q.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true}));
  sample.orders[0].spent=0.25;
  await sync();
  assert(q.value==="中文选词"&&document.activeElement===q&&!sent.length,"IME or draft changed");
  assert(document.querySelector("#orders details").open,"same revision evidence collapsed");
  sample.permissions.push("create");
  sample.targets.push({id:"other",label:"另一助手 · 目录 /private/project",ready:true,selectable:true,dotStatus:"running",runtimes:[]});
  await sync();el("new").querySelector("details").open=true;
  const choose=id=>{el("target").value=id;el("target").onchange()};
  choose("fixed");await el("saveTarget").onclick();
  assert(el("preferred").innerText.includes("空闲")&&preferences.length===1,"default target not saved");
  el("name").value="不应转交的草稿";
  window.confirm=()=>false;choose("other");window.confirm=()=>true;
  assert(el("target").value==="fixed"&&el("name").value,"rejected switch lost draft");
  choose("other");await sync();
  assert(!el("name").value&&el("selection").innerText.includes("工作中")&&el("preferred").innerText.includes("空闲"),"target or draft crossed");
  assert(q.value==="中文选词"&&topic.target==="fixed"&&!sent.length,"existing conversation reassigned");
  await el("useTarget").onclick();assert(el("target").value==="fixed","explicit return to default");
  choose("other");await el("saveTarget").onclick();
  assert(JSON.stringify(preferences)==='[{"target":"fixed"},{"target":"other"}]',"saved private label or directory");
  await el("forgetTarget").onclick();
  assert(!sample.preferred&&el("target").value==="other","forget changed current");
  choose("fixed");await el("saveTarget").onclick();choose("other");
  el("name").value="临时";sample.targets.pop();await sync();
  assert(!el("target").value&&!el("name").value&&q.value==="中文选词","silent reassignment on revocation");
  assert(!el("new").innerText.includes("/private/project"),"revoked directory retained");
  await sync();assert(!el("target").value&&el("notice").innerText.includes("重新选择"),"silently restored revoked selection");
  find("暂停").focus();
  sample.orders[0].revision++;
  await sync();
  assert(el("conversation").hidden&&!q.value&&document.activeElement.tagName==="H2","stale revision");
  assert(!document.querySelector("#orders details").open,"stale evidence carried over");
  assert(innerWidth===360&&document.documentElement.scrollWidth<=innerWidth,
    "width "+innerWidth+" content "+document.documentElement.scrollWidth);
  disconnected=true;
  await find("暂停").onclick();
  assert(sent.length===1&&sent[0].action.revision===2&&!el("check").hidden,"lost receipt");
  assert(el("console").disabled&&el("notice").innerText.includes("尚未确认送达"),"offline pause reported success");
  offline();
  assert(el("console").disabled,"offline controls enabled");
  disconnected=false;receiptState="unknown";window.confirm=()=>false;
  sample.orders[0].costPending=true;sample.orders[0].needsCheck=true;
  await sync();
  await el("check").onclick();
  assert(receipts[0]===sent[0].id&&!el("check").hidden&&sent.length===1,"unknown stop discarded or resent");
  assert(el("orders").innerText.includes("不能据此认定已停止")&&el("orders").innerText.includes("费用待核对"),"lost recovery warning");
  sample.orders[0].needsCheck=sample.orders[0].costPending=false;
  receiptState="accepted";window.confirm=()=>true;
  await sync();
  await el("check").onclick();
  assert(el("check").hidden&&sent.length===1&&receipts[1]===sent[0].id,"automatic replay");
  sample.permissions.push("inbox","request");
  sample.orders[0].canDispatch=true;
  sample.targets[0].runtimes=[{id:"rt",name:"执行器"}];
  await sync();
  assert(find("申请只读派发 · 执行器")&&!find("申请工作区写入 · 执行器")&&!el("verification").children.length,"ordinary pairing gained trust");
  sample.orders[0].canDispatch=false;
  await sync();
  assert(!find("申请只读派发 · 执行器"),"reserved budget still offered");
  sample.orders[0].canDispatch=true;
  sample.targets[0].canWrite=true;
  sample.passkey={trusted:true,registered:true,approvals:[{id:"a",summary:"Telegram 本人私聊 · 只读",expires:180001}]};
  await sync();
  assert(find("申请工作区写入 · 执行器")&&el("verification").innerText.includes("Telegram 本人私聊"),"missing authorized operation");
  delete sample.passkey;
  sample.orders[0].onController=true;
  sample.inbox=[{id:"wo",revision:2,request:"req",ticket:"one",title:"待答",target:"fixed",budget:1,summary:"两个问题"}];
  await sync();
  assert(!find("申请只读派发 · 执行器")&&!find("申请工作区写入 · 执行器")&&el("orders").innerText.includes("逐步核对"),"step dispatch leaked");
  assert(!el("verification").children.length,"stale approval");
  const answer=el("inbox").querySelector("textarea");
  assert(answer&&el("inbox").innerText.includes("q0"),"missing multiline answer");
  answer.value="q0: 离线\\nq1: 简报";
  sample.inbox=[{...sample.inbox[0],ticket:"renewed"},{...sample.inbox[0],request:"other"}];
  sample.orders[0].spent=0.5;
  await sync();
  assert(el("inbox").contains(answer)&&answer.value.includes("简报"),"poll discarded answer");
  await el("inbox").querySelector("button").onclick();
  assert(sent.length===2&&sent[1].action.text===answer.value&&sent[1].action.choice==="answer","multiline answer not sent");
  assert(sent[1].action.ticket==="renewed","sent obsolete ticket");
  sample.inbox=[{...sample.inbox[0],revision:3}];
  await sync();
  assert(!el("inbox").contains(answer)&&!el("inbox").querySelector("textarea").value,"stale answer transferred");
  sample.permissions.push("review","steps","dotControl");
  sample.dotControls=[{label:"项目助手",id:"dot-1",ticket:"version",choice:"resume"}];
  sample.orders[0].onController=false;
  sample.orders[0].steps=[{id:"s1",title:"独立核对",kind:"review",status:"pending",dependsOn:["s0"],dispatch:true,write:false}];
  sample.orders[0].criteria=[{id:"new",status:"pending",title:"核对"}];
  await sync();
  assert(find("s1 · 独立核对 · 申请只读派发 · 执行器")&&!find("s1 · 独立核对 · 申请工作区写入 · 执行器")&&!find("验收通过"),"step authority");
  assert(el("dotControls").innerText.includes("申请恢复整个 Dot"),"missing dot setting");
  sample.orders[0].steps[0].dispatch=false;sample.orders[0].steps[0].status="done";
  sample.dotControls=[];
  sample.orders[0].reviewPending=true;
  await sync();
  assert(!find("验收通过")&&!find("验收失败"),"review before execution settled");
  sample.orders[0].reviewPending=false;
  await sync();
  assert(find("验收通过")&&find("验收失败")&&!el("dotControls").children.length,"review controls or stale grant");
  // Planning preserves item-local questions and reviews an independent branch
  // without calling a model or changing the ordinary task controls.
  choose("fixed");
  el("planner").hidden=false;el("registration").hidden=false;
  const planItem={description:"只读，不发布",criteria:["有依据"],dependsOn:[]};
  const draft={title:"手机分项",target:el("target").value,globalQuestions:[],questions:["哪台机器"],items:[
    {...planItem,title:"待确认",questions:["哪台机器"]},
    {...planItem,title:"等前置",dependsOn:[0]}, {...planItem,title:"独立交付"}
  ]};
  showProposal(draft,"proposal-id");
  const checks=Array.from(el("proposal").querySelectorAll('input[type="checkbox"]'));
  const budgets=Array.from(el("proposal").querySelectorAll('input[type="number"]'));
  const targets=Array.from(el("proposal").querySelectorAll("select"));
  assert(checks.length===3&&!checks[0].checked&&checks[2].checked,"local question blocks independent work");
  budgets[1].value="1";budgets[2].value="1";
  targets[1].value="fixed";targets[2].value="fixed";
  const register=Array.from(el("proposal").querySelectorAll("button")).find(b=>b.textContent.includes("登记所选"));
  await register.onclick();
  assert(el("notice").textContent.includes("前置项"),"missing prerequisite accepted");
  checks[1].checked=false;
  let planAction;send=async action=>{planAction=action};
  await register.onclick();
  assert(planAction.assignments.length===1&&planAction.assignments[0].index===2,"independent selection lost original index");
  outcome({state:"accepted",order:"original-order",registered:[{index:2,order:"original-order"}],remaining:[
    {...draft.items[0],index:0},{...draft.items[1],index:1}
  ]},"register-id");
  assert(el("proposal").innerText.includes("其余事项尚未登记")&&el("proposal").innerText.includes("原前置项 · 1")&&
    el("proposal").innerText.includes("已登记原第 3 项"),"deferred branch or mapping lost");
  parent.document.body.dataset.verdict="pass";
})().catch(e=>{parent.document.body.dataset.verdict=e.message});
`;

it.runIf(process.env.OPENDOTS_OFFLINE_CHROME === "1")("窄屏同步、焦点、输入法、旧版本与断线回执", async () => {
  const dir = await mkdtemp(join(tmpdir(), "od-console-ui-"));
  try {
    const path = join(dir, "index.html");
    const frame = HTML.replace('<link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script>',
      () => "<style>" + CSS + "</style>").replace("</body>", () =>
      "<script>" + fixtures + JS + exercise + "</script></body>");
    // Headless Chrome may clamp the outer window to a desktop minimum.
    await writeFile(path, '<!doctype html><body><iframe width="360" height="800" srcdoc="' +
      frame.replaceAll("&", "&amp;").replaceAll('"', "&quot;") + '"></iframe></body>');
    const { stdout } = await promisify(execFile)("/usr/bin/google-chrome", [
      "--headless", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--disable-sync",
      "--disable-extensions", "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND",
      "--user-data-dir=" + join(dir, "profile"), "--window-size=360,800", "--virtual-time-budget=2500",
      "--dump-dom", pathToFileURL(path).href,
    ], { timeout: 25000 });
    expect(stdout.match(/<body[^>]*data-verdict="([^"]*)"/)?.[1]).toBe("pass");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 35000);
