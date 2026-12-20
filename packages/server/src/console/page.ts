// SPDX-License-Identifier: GPL-3.0-or-later
// 独立静态页面，不加载本机管理 SPA。设备凭据只由 HTTPS HttpOnly Cookie 持有。
export const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenDots · 远程任务</title>
<link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script></head>
<body><main><header><div><small>OpenDots / 远程任务</small><h1 id="title">正在核对设备</h1></div>
<button id="sync">同步</button></header><p id="connection" role="status"></p>
<section id="join" hidden><h2>配对此设备</h2><label>设备名称<input id="device" maxlength="40" autocomplete="off"></label>
<label>主控邀请<input id="invite" type="password" autocomplete="off"></label><button id="apply">申请配对</button>
<p id="comparison"></p><button id="claim" hidden>主控已确认，领取访问权</button></section>
<p role="alert" id="notice"></p><button id="check" hidden>核对原命令回执</button>
<fieldset id="console" hidden><section id="new" hidden><details><summary>新建任务</summary>
<label>负责人、项目和执行机<select id="target"></select></label><label>任务名称<input id="name" maxlength="140"></label>
<label>要求<textarea id="description" rows="3" maxlength="4000"></textarea></label>
<label>验收条件，每行一项<textarea id="criteria" rows="2" maxlength="4000"></textarea></label>
<label>预算（美元）<input id="budget" type="number" min="0.01" step="0.01"></label>
<button id="create">核对并登记</button></details></section>
<h2 id="count">可见任务</h2><div id="orders"></div></fieldset></main></body></html>`;

export const CSS = `
*{box-sizing:border-box}body{margin:0;background:#f3f6f5;color:#17282a;font:16px/1.6 system-ui,sans-serif}
main{max-width:760px;margin:auto;padding:20px 16px 80px;overflow-wrap:anywhere}
header{display:flex;align-items:center;justify-content:space-between;gap:14px}h1,h2,p{margin:0 0 8px}
h1{font-size:26px}h2{font-size:18px}small,#connection{color:#436264;font-size:14px}
section{background:white;border:1px solid #d3e2df;padding:16px;margin:16px 0;border-radius:16px}
fieldset{border:0;margin:0;padding:0;min-width:0}button,input,select,textarea{font:inherit;border-radius:10px;border:1px solid #acbfbb}
button{background:#115e56;color:white;padding:9px 14px;cursor:pointer;margin:6px 6px 6px 0;min-height:44px}
button:disabled{opacity:.5}label,summary{display:block;margin:8px 0;color:#284847;cursor:pointer;font-weight:600}
input,select,textarea{display:block;width:100%;padding:10px;background:white;color:#192f31;font-weight:400}#notice{color:#854516}
ul{padding-left:20px}details[open]{padding-bottom:8px}summary:before{content:"＋ "}details[open]>summary:before{content:"− "}
`;
export const JS = `"use strict";
const el=id=>document.getElementById(id);
const text=(id,t)=>{el(id).textContent=t};
const ui=(tag,t,parent)=>{const n=document.createElement(tag);n.textContent=t;parent.append(n);return n};
const setNotice=t=>text("notice",t);
let online=false,busy=false,seq=0,last=null,instance=null;
function lock(){el("console").disabled=busy||!online}
function offline(){
  online=false;lock();
  text("connection","主控离线或连接中断 · 上次同步 "+(last||"未知")+" · 不会自动补发操作");
}
async function api(path,body={}){
  const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json","X-OD-Console":"1"},body:JSON.stringify(body),signal:AbortSignal.timeout(15000),cache:"no-store",redirect:"error"});
  const data=await r.json().catch(()=>({}));
  if(!r.ok){const e=new Error(data.error||"请求未获确认"); e.status=r.status;throw e}
  return data;
}
function guard(fn){return async()=>{try{await fn()}catch(e){setNotice(e.message);if(!e.status)offline()}}}
function pairing(){
  online=false;lock();el("console").hidden=true;el("orders").replaceChildren();el("join").hidden=false;
  text("title","请配对设备");text("connection","未配对或授权已失效");
}
el("apply").onclick=guard(async()=>{
  const token=el("invite").value.trim();el("invite").value="";
  const p=await api("/join",{token,label:el("device").value});
  text("comparison","请在主控核对 "+p.check+"，三分钟内确认并领取。");
  el("claim").hidden=false;setNotice("");
});
el("claim").onclick=guard(async()=>{
  const p=await api("/claim");if(p.pending)return setNotice("请先在主控确认");
  el("claim").hidden=true;setNotice("");await sync();
});
const button=(p,t,fn)=>{const n=ui("button",t,p);n.onclick=guard(fn);return n};
function card(w,d){
  const target=d.targets.find(t=>t.id===w.target);
  const p=ui("section","",el("orders"));
  ui("small","版本 "+w.revision+" · "+(w.paused?"暂停":w.status)+" · "+(target.ready?"目标就绪":"目标离线，状态待核对"),p);
  ui("h2",w.title,p); ui("p",target.label,p);
  ui("small","发起端 "+w.source+" · 已计量 USD "+w.spent.toFixed(4)+" · 预算 USD "+(w.budget??"未设")+" · "+w.id,p);
  if(w.agent)ui("p","执行器 "+w.agent,p);
  if(w.accepted)ui("p","本版已接单",p);
  if(w.blocked)ui("p","前置材料已失效，请在主控核对。",p);
  else if(!w.ready)ui("p","等待前置交付通过验收。",p);
  if(w.strict)ui("p","严格限额下，当前执行器不可派发。",p);
  const list=ui("ul","",p);for(const c of w.criteria)ui("li",c.status+" · "+c.title+(c.evidence?" — "+c.evidence:""),list);
  if(w.closed)return;
  const addr={id:w.id,revision:w.revision};
  const act=(op,more={})=>send({...addr,op,...more});
  if(!w.paused&&!w.accepted&&w.ready&&!w.agent&&target.ready&&w.budget&&w.budget<=d.maxUsd&&d.permissions.includes("accept"))
    button(p,"确认接单",()=>{if(confirm("确认 "+target.label+" 接手第 "+w.revision+" 版？不会启动执行器。更换材料需先修订。"))return act("accept",{target:w.target})});
  if(d.permissions.includes("control")){
    if(!w.paused)button(p,"暂停",()=>act("pause"));
    else if(!w.blocked&&target.ready)button(p,"恢复",()=>{if(confirm("重新检查授权后恢复此版本？"))return act("resume")});
    button(p,"取消任务",()=>{if(confirm("将停止此任务，已发生的费用和改动无法撤回。继续？"))return act("cancel")});
  }
  if(w.paused&&target.ready&&d.permissions.includes("revise"))button(p,"修改计划",()=>{
    const description=prompt("新的任务要求");if(!description)return;
    const criteria=prompt("新的验收条件，用 | 分隔",w.criteria.map(c=>c.title).join("|"));
    if(criteria&&confirm("保存新版本并清空原有验收结论？"))return act("revise",{description,criteria:criteria.split("|")});
  });
  if(!w.paused&&!w.agent&&w.ready&&!w.strict&&target.ready&&w.budget&&w.budget<=d.maxUsd&&d.permissions.includes("request"))
    for(const r of target.runtimes)button(p,"申请只读派发 · "+r.name,()=>{
      const amount=w.reserve?prompt("本次预留金额（美元），实际费用可能更高。"):null;
      if(w.reserve&&amount===null)return;
      const reserveUsd=w.reserve?Number(amount):undefined;
      if(w.reserve&&!(reserveUsd>0&&reserveUsd<=w.budget))return alert("请填写不超过本单预算的正数。");
      if(confirm("由 "+d.label+" 调度，在 "+target.label+" 仅以只读、执行器断网方式执行。预算 USD "+w.budget+(w.reserve?"，预留 USD "+reserveUsd:"")+"，需主控本人独立核验。"))return act("request",{runtime:r.id,reserveUsd});
    });
}
async function sync(){
  const ticket=++seq;
  try{
    const d=await api("/snapshot");
    if(seq!==ticket)return;
    if(instance&&instance!==d.instance)record([]);
    instance=d.instance;last=new Date(d.at).toLocaleTimeString();
    el("join").hidden=true;el("console").hidden=false;
    text("title",d.label);text("connection",d.device+" · 在线 · "+last+" 同步 · "+(d.permissions.length?"受限操作":"只读")+" · "+new Date(d.expires).toLocaleString()+" 到期");
    const previous=el("target").value;el("target").replaceChildren();
    ui("option","请选择执行目标",el("target")).value="";
    for(const t of d.targets)if(t.ready)ui("option",t.label,el("target")).value=t.id;
    el("target").value=previous;
    el("budget").max=String(d.maxUsd);
    el("new").hidden=!d.permissions.includes("create");
    text("count","可见任务 · "+d.orders.length);el("orders").replaceChildren();
    for(const w of d.orders)card(w,d);
    online=true;lock();
  }catch(e){if(seq!==ticket)return;if(e.status===401)pairing();else offline()}
}
function ids(){return (sessionStorage.getItem("receipt")||"").split(",").filter(Boolean)}
function record(list){
  if(list.length)sessionStorage.setItem("receipt",list.join(","));else sessionStorage.removeItem("receipt");
  el("check").hidden=!list.length;
}
function discard(id){record(ids().filter(v=>v!==id))}
function outcome(r,id){
  setNotice(({accepted:"主控已受理，请核对最新任务状态。",pending:"待主控独立验证，请稍后核对回执。",rejected:"主控已拒绝，请重新核对权限和版本。",unknown:"送达待确认，请查询原回执，不要重复提交。"})[r.state]);
  if(["accepted","rejected"].includes(r.state))discard(id)
}
async function send(action){
  if(!online||busy)return;
  if(ids().length&&action.op!=="pause")return setNotice("请先核对上次操作的回执，避免重复提交。紧急暂停始终可用。");
  const id=crypto.randomUUID();record([...ids(),id]);
  ++seq;busy=true;lock();
  try{const r=await api("/act",{id,action});outcome(r,id);if(action.op==="create"&&r.state==="accepted"){
    for(const field of ["name","description","criteria","budget"])el(field).value="";
    el("new").querySelector("details").open=false;
  }}
  catch(e){if(e.status&&e.status<500){discard(id);setNotice(e.message)}
    else outcome({state:"unknown"},id)}
  finally{busy=false;await sync();lock()}
}
el("check").hidden=!sessionStorage.getItem("receipt");
el("check").onclick=guard(async()=>{const id=ids()[0];if(!id)return;
  const r=await api("/receipt",{id});outcome(r,id);
  if(r.state==="unknown"&&confirm("主控尚无回执。请先核对任务，确认后可清除本机提醒。此操作不会重发。")){
    discard(id);
  }await sync()});
el("create").onclick=guard(async()=>{
  const target=el("target").value,title=el("name").value.trim(),budget=Number(el("budget").value),description=el("description").value.trim();
  const criteria=el("criteria").value.split("\\n").filter(v=>v.trim());
  if(!target||!title||!description||!criteria.length||!budget||!el("budget").validity.valid)return setNotice("请完整填写任务并检查预算上限。");
  if(confirm(el("target").selectedOptions[0].textContent+" · "+title+" · USD "+budget+"。只登记，未派发执行。"))await send({op:"create",target,title,budget,description,criteria});
});
el("sync").onclick=sync;
window.addEventListener("offline",offline);window.addEventListener("online",sync);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)sync()});
setInterval(()=>{if(online&&!busy&&!document.hidden)sync()},15000);sync();
`;
