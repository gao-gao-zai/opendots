// SPDX-License-Identifier: GPL-3.0-or-later
// 独立静态页面，不加载本机管理 SPA。设备凭据只由 HTTPS HttpOnly Cookie 持有。
export const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenDots · 远程任务</title>
<link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script></head>
<body><main><header><div><small>OpenDots / 远程任务</small><h1 id="title">正在核对设备</h1></div>
<button id="sync">同步</button></header><p id="connection" role="status"></p>
<section id="remoteControls" hidden aria-label="停止与主控入口"><label>本页获准的进行中事项<select id="stopTarget"></select></label>
<button id="stopNow">停止本项新增动作</button><small id="stopStatus" role="status"></small>
<p>回到运行 OpenDots 的电脑，打开主控「活动」或「收件箱」，用原完整任务编号核对。停止受理后仍需核实在途动作。</p></section>
<section id="join" hidden><h2>配对此设备</h2><label>设备名称<input id="device" maxlength="40" autocomplete="off"></label>
<label>主控邀请<input id="invite" type="password" autocomplete="off"></label><button id="apply">申请配对</button>
<p id="comparison"></p><button id="claim" hidden>主控已确认，领取访问权</button></section>
<p role="alert" id="notice"></p><button id="check" hidden>核对原命令回执</button>
<fieldset id="console" hidden><div id="verification"></div>
<section id="activity"><h2>本页活动</h2><p id="activityScope">按本设备当前权限与本页筛选展示；完整范围请翻页或查找。点击事项会重新核权，再回到原项。</p><div id="activityList"></div></section>
<section><label>直接说需求<textarea id="plainInput" maxlength="1500" rows="2" autocomplete="off" aria-controls="commandOptions" aria-expanded="false" aria-describedby="commandHelp" placeholder="输入 / 查找本页操作，或直接说需求"></textarea></label>
<small id="commandHelp">/ 搜索本页命令；↑↓ 选择，Tab 或 Enter 填入，Esc 收起。再点下方按钮打开对应入口。</small>
<div id="commandOptions" role="listbox" aria-label="本设备可用命令" hidden></div><p id="commandHint" role="status" hidden></p>
<button id="plainGo">发送并预览</button><button id="plainClear">清除输入</button>
<small>普通问题核对 Dot 与模型费用后回答。任务操作先定位并预览，修改、恢复和取消须单独确认；不会代为批准。</small><p id="plainNotice" role="status"></p><div id="plainPreview"></div></section>
<section id="privateChat" hidden><details><summary>独立问答</summary>
<label>选择 Dot<select id="chatDot" autocomplete="off"></select></label>
<label>本次提问<textarea id="chatInput" rows="3" maxlength="1500" autocomplete="off"></textarea></label>
<label>本页回答偏好<select id="chatStyle"><option value="brief">简洁</option><option value="detail">详细</option></select></label>
<button id="chatSend">确认后提问</button><button id="chatClear">清空</button>
<p>默认只问一次，不读取历史或任务。回答仅供参考。</p>
<details id="chatWindow"><summary>临时追问与跨端接续</summary>
<p>临时问答默认仅在主控内存保留最近三轮、15 分钟。可主动每次延长最多 15 分钟，首次提问起总共不超过一小时，且不超本设备和来源授权。重启后失效。回看、延长和交接不调用模型。</p>
<label>下次提问<select id="chatMode"><option value="once">只问一次</option><option value="new">新建临时问答</option><option value="resume">继续当前临时问答</option></select></label>
<button id="chatRead">重查上次临时回答</button><button id="chatForget">删除临时问答</button>
<button id="chatHistory">回看保留的三轮</button><button id="chatExtend">延长保留时间</button>
<button id="chatShare">一次性复制问答</button><button id="chatLink">双向接续问答</button>
<p>复制仅含此刻三轮。双向接续需另一本人端预览确认，随后两端共用最新三轮和保留期限，每次提问仍需确认费用，同一时刻只生成一次。任一端删除、撤权或到期将撤回双方；最多两个端，不能转授，重启失效。</p>
<label>从另一本人端接收<input id="chatCode" autocomplete="off" placeholder="粘贴一次性交接码"></label>
<button id="chatTake">预览并确认接收</button><p id="chatNotice" role="status"></p></details>
<pre id="chatReply" role="status"></pre></details></section>
<section id="new" hidden><details><summary>规划与登记</summary>
<label>当前负责人、项目和执行机<select id="target" autocomplete="off"></select></label>
<p id="selection" role="status"></p><p id="preferred"></p>
<button id="saveTarget">设为新任务默认目标</button><button id="useTarget">使用默认目标</button>
<button id="forgetTarget">清除首选</button>
<p><small>只影响本页的新任务和规划。默认目标仅在本次设备配对期间有效，重新打开页面时载入。旧任务仍由原负责人处理。</small></p>
<div id="planner" hidden><label>交给总 Dot 的需求<textarea id="prompt" rows="3" maxlength="4000"></textarea></label>
<button id="plan">请求规划提案</button><div id="proposal"></div></div>
<div id="registration"><label>任务名称<input id="name" maxlength="140"></label>
<label>要求<textarea id="description" rows="3" maxlength="4000"></textarea></label>
<label>验收条件，每行一项<textarea id="criteria" rows="2" maxlength="4000"></textarea></label>
<label>预算（美元）<input id="budget" type="number" min="0.01" step="0.01"></label>
<button id="create">核对并登记</button></div></details></section>
<section id="conversation" hidden><h2 id="topic"></h2>
<small>最近 40 条 · 仅本次入口内获准此目标问答的设备共享。回答仅供参考，不会执行操作或修改任务。</small>
<div id="messages" aria-live="polite"></div>
<div id="composer"><label>向专业 Dot 追问<textarea id="question" maxlength="1500" rows="3" autocomplete="off"></textarea></label>
<button id="ask">确认提问</button></div>
<button id="dismiss">关闭问答</button></section>
<section id="continuations"><h2>保存的分批待办</h2><p>仅在主动保存后保留最小交付清单。接续需要当前授权、原目标版本和再次确认，不会恢复执行批准。</p><button id="listContinuations">查看获准待办</button><div id="continuationList"></div><div id="continuationDetail"></div></section>
<div id="dotControls"></div><div id="inbox"></div><p id="inboxScope" hidden>这里只列本设备获准处理的请求。完整待办和仅主控可办的审批，请在主控收件箱核对。</p><h2 id="count" aria-live="polite">可见任务</h2>
<label>查找任务<input id="search" type="search" maxlength="256" placeholder="私聊短号、任务、负责人或执行机" autocomplete="off"></label>
<label>显示范围<select id="filter">
<option value="all">全部任务</option><option value="active">未结束</option>
<option value="paused">已暂停</option><option value="check">执行或费用待核对</option>
</select></label><button id="reset" hidden>清除筛选</button>
<div id="filterBusy" hidden><span role="status">正在筛选，仍可提交停止。下方保留上次结果。</span> <span id="filterTime"></span> <button id="cancelFilter">取消筛选</button></div>
<nav aria-label="任务翻页" id="pager" hidden>
<button id="prev">上一页</button> <button id="next">下一页</button></nav>
<p id="empty" hidden></p><div id="orders"></div></fieldset></main></body></html>`;

export const CSS = `
*{box-sizing:border-box}body{margin:0;background:#f3f6f5;color:#17282a;font:16px/1.6 system-ui,sans-serif}
main{max-width:760px;margin:auto;padding:20px 16px 80px;overflow-wrap:anywhere}
header{display:flex;align-items:center;justify-content:space-between;gap:14px}h1,h2,p{margin:0 0 8px}
h1{font-size:26px}h2{font-size:18px}small,#connection{color:#436264;font-size:14px}
section{background:white;border:1px solid #d3e2df;padding:16px;margin:16px 0;border-radius:16px}
#messages{max-height:40vh;overflow:auto;margin:12px 0}#messages p,#proposal p,#inbox p,#verification p{white-space:pre-wrap}
#messages p{background:#eff5f3;padding:10px;border-radius:10px}#messages p.user{margin-left:10%;background:#d7eee8}
fieldset{border:0;margin:0;padding:0;min-width:0}button,input,select,textarea{font:inherit;border-radius:10px;border:1px solid #acbfbb;max-width:100%;min-width:0}
:focus-visible{outline:3px solid #1b7191;outline-offset:3px}button{overflow-wrap:anywhere}
button{background:#115e56;color:white;padding:9px 14px;cursor:pointer;margin:6px 6px 6px 0;min-height:44px}
button:disabled{opacity:.5}label,summary{display:block;margin:8px 0;color:#284847;cursor:pointer;font-weight:600}
input,select,textarea{display:block;width:100%;padding:10px;background:white;color:#192f31;font-weight:400}#notice{color:#854516}
input[type=checkbox]{display:inline-block;width:auto;min-width:22px;min-height:22px;margin-left:10px;vertical-align:middle}
ul{padding-left:20px}details[open]{padding-bottom:8px}summary:before{content:"＋ "}details[open]>summary:before{content:"− "}
#commandOptions{max-height:260px;overflow:auto;border:1px solid #acbfbb;border-radius:10px;margin:8px 0}
#commandOptions [role=option]{padding:8px 12px;cursor:pointer;border-bottom:1px solid #e4ece9}
#commandOptions [aria-selected=true]{background:#d7eee8;outline:2px solid #115e56;outline-offset:-2px}
#commandHint{font-size:14px;color:#436264}
#remoteControls{position:sticky;top:0;z-index:2;box-shadow:0 4px 12px #17282a18}#remoteControls p{font-size:13px}#activityList button{display:block;width:100%;text-align:left}
@media(max-width:420px){main{padding:10px 10px 72px}section{padding:12px}#remoteControls{padding:8px 12px}#remoteControls label{font-size:14px;margin:0}#remoteControls p{margin:0}h1{font-size:21px}}
`;
export const JS = `"use strict";
const el=id=>document.getElementById(id);
const text=(id,t)=>{el(id).textContent=t};
const ui=(tag,t,parent)=>{const n=document.createElement(tag);n.textContent=t;parent.append(n);return n};
const setNotice=t=>text("notice",t);
let online=false,busy=false,seq=0,last=null,instance=null,deviceId=null,topic=null,threadSeq=0,expiry;
let windowInfo=null,offset=0,refreshFilter,scan=null;
function cancelScan(){
  if(scan){scan.abort();scan=null;}
  el("filterBusy").hidden=true;
}
async function fetchPage(){
  cancelScan();
  const controller=new AbortController(),start=performance.now();
  scan=controller;
  const progress=setInterval(()=>{
    if(scan!==controller)return;
    el("filterBusy").hidden=false;
    text("filterTime",Math.floor((performance.now()-start)/1000)+" 秒");
  },500);
  try{
    return await api("/orders",{offset,query:el("search").value,filter:el("filter").value,thread:topic||undefined},controller.signal);
  }finally{
    clearInterval(progress);
    if(scan===controller){scan=null;el("filterBusy").hidden=true;}
  }
}
let stopRows=[],stopping=false,answerReading=false,answerTimer,answerEpoch=0,answerGrant="";
function reference(key){try{return JSON.parse(sessionStorage.getItem(key)||"null")}catch{return null}}
function saveReference(key,id,ticket){sessionStorage.setItem(key,JSON.stringify({instance,device:deviceId,id,ticket}))}
let plainRequest=0,plainContext=null;
let targetView="",threadView="",reading=0,currentTarget="",preferred="";
const pendingViews=new Map(),orderViews=new Map();
function lock(){el("console").disabled=busy||!online;el("stopNow").disabled=!online||stopping||!stopRows.length;el("stopTarget").disabled=!online||stopping}
function offline(){
  cancelScan();
  ++answerEpoch;++chatWindowRequest;
  ++seq;++threadSeq;
  syncCommands(null);
  online=false;lock();
  text("connection","主控离线或连接中断 · 上次同步 "+(last||"未知")+" · 输入草稿仍保留在本页；恢复连接后只同步状态，不会自动补发操作。暂停请求未确认送达前，不能认定执行器已停止。");
}
async function api(path,body={},cancel){
  const headers={"Content-Type":"application/json","X-OD-Console":"1"};
  if(deviceId)headers["X-OD-Device"]=deviceId;
  const model=path==="/act"&&(body.action?.op==="chat"||body.action?.op==="plan");
  const timeout=AbortSignal.timeout(model?70000:15000);
  const r=await fetch(path,{method:"POST",headers,body:JSON.stringify(body),signal:cancel?AbortSignal.any([cancel,timeout]):timeout,cache:"no-store",redirect:"error"});
  const data=await r.json().catch(()=>({}));
  if(!r.ok){const e=new Error(data.error||"请求未获确认"); e.status=r.status;throw e}
  return data;
}
function guard(fn){return async()=>{try{await fn()}catch(e){setNotice(e.message);if(e.status===401)pairing();else if(!e.status)offline()}}}
function closeThread(){
  sessionStorage.removeItem("consoleThread");
  ++threadSeq;topic=null;threadView="";el("conversation").hidden=true;el("messages").replaceChildren();text("topic","");el("question").value="";
}
function clearDraft(){
  el("proposal").replaceChildren();
  el("continuationList").replaceChildren();el("continuationDetail").replaceChildren();
  for(const id of ["name","description","criteria","budget","prompt"])el(id).value="";
}
function clearPlain(){++plainRequest;plainContext=null;el("plainInput").value="";text("plainNotice","");el("plainPreview").replaceChildren();closeCommands()}
function pairing(){
  cancelScan();
  ++answerEpoch;answerGrant="";
  sessionStorage.removeItem("consoleAnswer");clearTimeout(answerTimer);stopRows=[];el("remoteControls").hidden=true;el("activityList").replaceChildren();
  syncCommands(null);
  clearPlain();
  comparison="";verificationView="";el("verification").replaceChildren();
  currentTarget="";preferred="";text("selection","");text("preferred","");
  targetView="";pendingViews.clear();el("inbox").replaceChildren();el("inboxScope").hidden=true;el("dotControls").replaceChildren();dotView="";
  clearChat();el("chatDot").replaceChildren();delete el("chatDot").dataset.key;el("chatStyle").value="brief";
  orderViews.clear();windowInfo=null;clearTimeout(refreshFilter);resetFilters();
  ++seq;clearTimeout(expiry);deviceId=null;closeThread();clearDraft();el("target").replaceChildren();
  online=false;lock();el("console").hidden=true;el("orders").replaceChildren();el("join").hidden=false;
  el("check").hidden=true;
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
// Activity uses only the existing scoped, redacted console projection.
function remoteActivity(d){
  const rows=d.pinned?[...d.orders.filter(w=>w.id!==d.pinned.id),d.pinned]:d.orders;
  const selected=el("stopTarget").value;
  stopRows=d.permissions.includes("control")?rows.filter(w=>!w.closed&&!w.paused):[];
  const options=el("stopTarget");options.replaceChildren();
  for(const w of stopRows)ui("option",w.title+" · "+w.code,options).value=w.id;
  if(stopRows.some(w=>w.id===selected))options.value=selected;
  el("remoteControls").hidden=false;
  const list=el("activityList"),key=JSON.stringify([rows,d.inbox]);
  if(list.dataset.key===key)return;
  list.dataset.key=key;list.replaceChildren();
  const pending=new Set((d.inbox||[]).map(r=>r.id));
  for(const [bucket,label] of [["attention","需要你"],["running","进行中"],["watching","持续关注 / 已暂停"],["done","已完成"]]){
    const matches=rows.filter(w=>(pending.has(w.id)||w.needsCheck||w.costPending?"attention":w.activity||(w.closed?"done":w.paused?"watching":"running"))===bucket);
    ui("h3",label+" · "+matches.length,list);
    for(const w of matches)button(list,w.title+" · "+w.code+" · 继续原项",()=>continueOrder({id:w.id,target:w.target,revision:w.revision}));
  }
}
async function continueOrder(ref){
  if(!online||busy)return;
  const source=deviceId,view=await api("/orders",{offset:0,query:ref.id,filter:"all",thread:ref});
  if(!online||source!==deviceId)return;
  const w=[...view.orders,...(view.pinned?[view.pinned]:[])].find(w=>w.id===ref.id&&w.target===ref.target&&w.revision===ref.revision);
  if(!w)return setNotice("原项版本或权限已变化，请重新查找当前事项；未自动改换对象。");
  el("search").value=w.id;el("filter").value="all";offset=0;
  await sync();
  if(!online||source!==deviceId)return;
  if(view.permissions.includes("ask")){topic={id:w.id,target:w.target,revision:w.revision};showThread(w,view);el("conversation").scrollIntoView();}
  else setNotice("已回到原项。此设备没有原项问答权限；请用完整编号 "+w.id+" 在主控活动继续。");
}
async function stopNow(){
  if(!online||stopping)return;
  const w=stopRows.find(w=>w.id===el("stopTarget").value);
  if(!w||!confirm(w.title+" · "+w.id+" · 第 "+w.revision+" 版。冻结新增动作并请求停止在途执行？"))return;
  const source=deviceId,id=crypto.randomUUID();record([...ids(),id]);stopping=true;lock();
  text("stopStatus","正在提交停止，请等待受理回执。");
  try{
    const r=await api("/act",{id,action:{op:"pause",id:w.id,revision:w.revision}});
    if(source!==deviceId)return;
    if(["accepted","rejected"].includes(r.state))discard(id);
    text("stopStatus",r.state==="accepted"?"已受理停止新增动作；在途执行及费用仍待核实。":"停止未获确认，请核对原命令回执与当前版本。");
  }catch(e){
    if(e.status===401)pairing();
    else{text("stopStatus","停止结果未知，请核对原命令回执；不能认定已经停止。");if(!e.status)offline();}
  }finally{stopping=false;await sync();lock();}
}
el("stopNow").onclick=guard(stopNow);
async function recoverAnswer(){
  const ref=reference("consoleAnswer");
  if(!ref||!online||answerReading||busy)return;
  if(ref.instance!==instance||ref.device!==deviceId){sessionStorage.removeItem("consoleAnswer");return;}
  answerReading=true;
  const context=answerContext(ref.id);
  try{
    const r=await api("/receipt",{id:ref.id,recover:true});
    if(!answerCurrent(context))return;
    if(r.reply)presentAnswer(r,context);
    else if(r.state!=="planning"){sessionStorage.removeItem("consoleAnswer");clearTimeout(answerTimer);text("chatReply","");text("chatNotice","原回答已过期或授权已变化，未恢复正文，也未重复提问。");}
  }finally{answerReading=false;}
}
function answerContext(id){
  const ref=reference("consoleAnswer");
  return ref?.id===id&&ref.device===deviceId&&ref.instance===instance?
    {id,ticket:ref.ticket,device:deviceId,instance,epoch:answerEpoch,grant:answerGrant}:null;
}
function answerCurrent(context){
  const ref=reference("consoleAnswer");
  return !!context&&online&&context.epoch===answerEpoch&&context.grant===answerGrant&&context.device===deviceId&&
    context.instance===instance&&ref?.id===context.id&&ref.device===context.device&&ref.instance===context.instance&&
    ref.ticket===context.ticket&&el("chatDot").value===context.ticket;
}
function presentAnswer(r,context){
  if(!answerCurrent(context)||!r.reply||r.chatTicket!==context.ticket||!(r.answerExpires>Date.now()))return false;
  displayAnswer(r);return true;
}
function displayAnswer(r){
  text("chatReply",r.reply);text("chatNotice","完整回答已收到。回答仅供参考，不代表执行结果。");
  if(r.suggestion)showConversationSuggestion(r);
  clearTimeout(answerTimer);
  if(r.answerExpires)answerTimer=setTimeout(()=>{text("chatReply","");sessionStorage.removeItem("consoleAnswer");text("chatNotice","本次回答保留已到期。");},Math.max(0,r.answerExpires-Date.now()));
  if(r.chatVersion)rememberChatWindow({version:r.chatVersion,expires:r.chatExpires});
}
function showConversationSuggestion(r){
  const suggestion=r.suggestion,source=deviceId,grant=answerGrant,ticket=el("chatDot").value;
  const valid=()=>online&&source===deviceId&&grant===answerGrant&&ticket===el("chatDot").value&&r.answerExpires>Date.now();
  const next={proposal:"可核对下面的新任务草案，再到规划与登记选择负责人、范围和预算。",status:"请从本设备获准任务中选择本次查询对象。",evidence:"请从获准任务中选择本项，再展开已登记的验收依据。",control:"请先选择本次任务并核对原版本，再使用原任务上的操作逐次确认。",config_help:"设置说明请到主控设置搜索核对。",config_edit:"请回主控设置，核对对象、字段和差异后独立批准。",clarify:"请补充本次对象、范围或缺少的上下文。临时追问须明确选择，不会自动读取其他会话。"}[suggestion.kind];
  if(!next)return;
  const panel=ui("section","",el("chatReply"));
  ui("p","AI 理解建议 · 尚未执行",panel);
  if(suggestion.draft)ui("pre",suggestion.draft,panel);
  ui("p",next,panel);
  if(["status","evidence","control"].includes(suggestion.kind))button(panel,"选择获准任务",()=>{
    if(!valid())return;
    el("search").value="";el("filter").value="all";offset=0;applyFilters();el("search").focus();
  });
  if(suggestion.kind==="proposal"&&!el("new").hidden)button(panel,"打开规划与登记",()=>{
    if(!valid())return;
    el("new").querySelector("details").open=true;el("target").focus();
  });
}
let comparison="",verificationView="";
const bytes=s=>Uint8Array.from(atob(s.replaceAll("-","+").replaceAll("_","/")),c=>c.charCodeAt(0));
const encode=v=>btoa(String.fromCharCode(...new Uint8Array(v))).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
async function verifyAction(item){
  if(!online||busy)return;
  if(!window.PublicKeyCredential)return setNotice("此浏览器没有通行密钥功能，请在主控核验。");
  if(item&&!confirm(item.summary+"\\n核对本次操作并验证本人？"))return;
  const source=deviceId,action=item?.id||"enroll";
  busy=true;lock();
  try{
    const c=await api("/challenge",{action});
    if(source!==deviceId||!online)return;
    let id=c.credential,spki;
    if(!item){
      const user={id:new TextEncoder().encode(source),name:"OpenDots "+source.slice(0,8),displayName:el("title").textContent};
      const fresh=await navigator.credentials.create({publicKey:{rp:{id:c.rpId,name:"OpenDots"},user,
        challenge:bytes(c.challenge),pubKeyCredParams:[{type:"public-key",alg:-7}],attestation:"none",
        authenticatorSelection:{userVerification:"required"},timeout:60000}});
      id=encode(fresh.rawId);spki=fresh.response.getPublicKey();
      if(!spki||fresh.response.getPublicKeyAlgorithm()!==-7)throw new Error();
    }
    const result=await navigator.credentials.get({publicKey:{rpId:c.rpId,challenge:bytes(c.challenge),
      allowCredentials:[{type:"public-key",id:bytes(id)}],userVerification:"required",timeout:60000}});
    if(source!==deviceId||!online)return;
    const r=result.response;
    const proof={id:encode(result.rawId),auth:encode(r.authenticatorData),signature:encode(r.signature),
      user:r.userHandle?encode(r.userHandle):null,client:encode(r.clientDataJSON)};
    if(item){
      const out=await api("/confirm",{action,proof});
      setNotice(out.state==="accepted"?"验证已通过，主控已受理。请核对最新状态。":"操作未生效，请重新核对。");
      if(out.state==="accepted"&&item.receipt)discard(item.receipt);
    }else{
      const hash=await crypto.subtle.digest("SHA-256",spki);
      await api("/enroll",{spki:encode(spki),proof});
      comparison=Array.from(new Uint8Array(hash).slice(0,16),byte=>byte.toString(16).padStart(2,"0")).join("");
      setNotice("请在主控刷新，核对指纹。");
    }
  }catch(e){setNotice(e.status?e.message:"未确认验证结果。请先核对原回执或任务状态，勿重复提交。")}
  finally{busy=false;await sync();lock()}
}
function syncVerification(d){
  const vk=d.passkey,stamp=JSON.stringify([d.deviceId,vk,comparison]);
  if(stamp===verificationView)return;
  verificationView=stamp;
  const list=el("verification");list.replaceChildren();
  if(!vk)return;
  if(!vk.trusted){
    const section=ui("section","",list);
    ui("h2","登记本人通行密钥",section);
    if(!vk.registered){
      ui("p","仅支持私网 HTTPS 专用域名。创建凭据后还需验证持有并在主控核对指纹。",section);
      button(section,"创建并验证通行密钥",()=>verifyAction());
    }else ui("p",comparison?"请在主控核对指纹 "+comparison:"无法核对原登记指纹，请等待过期后重新登记。",section);
  }
  for(const item of vk.approvals){
    const section=ui("section","",list);
    ui("h2","确认本次操作",section);ui("p",item.summary,section);
    ui("small","有效至 "+new Date(item.expires).toLocaleString(),section);
    button(section,"用通行密钥核验并提交",()=>verifyAction(item));
  }
}
async function readThread(){
  const ticket=++threadSeq;reading=ticket;
  try{
    const {messages}=await api("/thread",topic);
    if(ticket!==threadSeq||!topic)return;
    const current=JSON.stringify(messages);
    if(threadView===current)return;
    threadView=current;
    const list=el("messages"),follow=list.scrollTop+list.clientHeight>=list.scrollHeight-12;
    list.replaceChildren();
    const answered=new Set(messages.filter(m=>!m.user).map(m=>m.question));
    for(const m of messages){
      ui("small",(m.user?"设备提问":"专业 Dot 回复")+" #"+m.question.slice(0,8)+" · "+new Date(m.at).toLocaleString(),list);
      ui("p",m.text,list).className=m.user?"user":"reply";
      if(m.user&&!answered.has(m.question))ui("small",(m.phase||"暂未收到这条提问的回复")+"，不会自动重发。",list);
    }
    if(!messages.length)ui("p","本版尚无私网问答。",list);
    if(follow)list.scrollTop=list.scrollHeight;
  }catch(e){
    if(ticket!==threadSeq)return;
    if(e.status===401)pairing();
    else if(e.status===403){closeThread();setNotice("问答授权或版本已变更，请重新核对。")}
    else offline();
  }finally{if(reading===ticket)reading=0}
}
function showThread(w,d){
  saveReference("consoleThread",{id:w.id,target:w.target,revision:w.revision});
  const t=d.targets.find(t=>t.id===w.target);
  text("topic",w.title+" · 版本 "+w.revision+" · "+t.label);
  el("conversation").hidden=false;
  el("composer").hidden=!w.canAsk||w.closed||w.paused||!w.ready||!t.ready||!w.budget||w.spent>=w.budget||w.budget>d.maxUsd;
  void readThread();
}
el("dismiss").onclick=closeThread;
el("ask").onclick=guard(async()=>{
  const question=el("question").value.trim();
  if(!topic||!question)return;
  if(confirm(el("topic").textContent+"。将问题、本版私网问答和任务与验收状态发给已配置的 API 模型，可能另行计费。继续？"))
    await send({op:"ask",...topic,text:question});
});
let dotView="";
function syncDotControls(d){
  const list=el("dotControls"),stamp=JSON.stringify([d.deviceId,d.dotControls]);
  if(dotView===stamp)return;
  dotView=stamp;list.replaceChildren();
  if(!d.dotControls?.length)return;
  const section=ui("section","",list);
  ui("h2","负责人设置",section);
  ui("p","影响该负责人的所有工作，包括本设备看不到的任务。暂停整个 Dot 不会停止已启动的执行器。",section);
  for(const {id,label,ticket,choice} of d.dotControls){
    const resume=choice==="resume",action=(resume?"申请恢复":"暂停")+"整个 Dot · "+label+" · "+id;
    button(section,action,()=>{
      if(confirm(action+"？"+(resume?"将唤醒积压工作，可能调用模型并产生费用。需本人独立验证。":"要停止单项任务请在任务卡上暂停。")))
        return send({op:"dot",id,ticket,choice});
    });
  }
}
function card(w,d){
  const target=d.targets.find(t=>t.id===w.target);
  const p=document.createElement("section");
  ui("small","短号 "+w.code+" · 版本 "+w.revision+" · "+(w.paused&&!w.closed?"暂停":w.status)+" · "+(target.ready?"目标就绪":"目标离线，状态待核对"),p);
  const heading=ui("h2",w.title,p);heading.tabIndex=-1;p.dataset.order=w.id;
  ui("p",target.label+" · 负责人"+dotState(target.dotStatus),p);
  ui("small","发起端 "+w.source+" · 已计量 USD "+w.spent.toFixed(4)+" · 预算 USD "+(w.budget??"未设")+" · "+w.id,p);
  if(w.agent&&target.ready&&!w.needsCheck)ui("p","执行器 · "+(w.agentLabel||w.agent),p);
  if(w.needsCheck||!target.ready)ui("p","执行机或收尾状态待核实。请在主控核对进程和检查点，不能据此认定已停止。",p);
  if(w.recoveryPending&&!w.closed)ui("p","请先在主控核实原轮次，再修订或验收。",p);
  if(w.costPending)ui("p","费用待核对，已计量金额不代表最终支出。",p);
  if(w.accepted)ui("p","本版已接单",p);
  if(w.blocked)ui("p","前置材料已失效，请在主控核对。",p);
  else if(!w.ready)ui("p","等待前置交付通过验收。",p);
  if(w.onController&&!w.closed)ui("p","请在主控逐步核对计划、修订和派发。",p);
  if(w.lockedRules&&!w.closed)ui("p","含指定检查或适用条件，请在主控修订验收规则。",p);
  if(w.strict)ui("p","严格限额下，当前执行器不可派发。",p);
  const steps=w.steps||[];
  const reviewable=w.status==="working"&&!w.closed&&!w.onController&&!w.paused&&w.ready&&target.ready&&w.ownerReady!==false&&!w.needsCheck&&!w.costPending&&!w.reviewPending&&d.permissions.includes("review");
  const addr={id:w.id,revision:w.revision};
  const act=(op,more={})=>send({...addr,op,...more});
  for(const s of steps){
    const header=s.id+" · "+s.title;
    ui("p",header+" · "+(s.kind==="review"?"独立只读审查":"执行")+" · "+s.status,p);
    if(s.dependsOn.length)ui("small","前置步骤 "+s.dependsOn.join("、"),p);
    const attempt=w.attempt?.stepId===s.id?w.attempt:null;
    const proof=attempt||s;
    if(proof.turnId)ui("p",["轮次 "+proof.turnId,proof.status,proof.report,proof.checkRunId,proof.checkStatus,proof.proofHead,proof.checkTree].filter(Boolean).join(" · "),p);
    if(reviewable&&attempt)for(const failed of [false,true])button(p,failed?"记录本步失败":"确认本步通过",()=>{
      const failure=failed?prompt("本步未通过的依据（最多 500 字）")?.trim():undefined;
      if(failed&&!failure)return;
      if(confirm(header+" · "+attempt.turnId+"，申请核验"+(failed?"失败并阻止后续步骤":"通过并允许后续步骤")+"？"))
        return act("confirmStep",{stepId:s.id,turnId:attempt.turnId,failure});
    });
  }
  const list=ui("ul","",p);
  for(const c of w.criteria){
    const item=ui("li",c.status+" · "+c.title,list);
    if(reviewable&&c.status==="pending"&&steps.every(s=>s.status==="done"))for(const status of ["passed","failed"]){
      const verdict=status==="passed"?"通过":"失败";
      button(item,"验收"+verdict,()=>{
        const evidence=prompt("填写核对依据（最多 500 字）")?.trim();
        if(evidence&&confirm(c.title+" · "+verdict+" · "+evidence+"。全部通过将结束任务。申请本人验证？"))
          return act("review",{criterionId:c.id,status,evidence});
      });
    }
    if(!c.evidence&&!c.check&&!c.commit&&!c.proofHead&&!c.tree)continue;
    const detail=ui("details","",item);detail.dataset.criterion=c.id;
    ui("summary","查看验收依据 · "+c.id,detail);
    ui("small",[target.label,"版本 "+w.revision,c.source==="owner"?"本人核对":c.source==="check"?"自动检查":"",c.reviewedAt&&new Date(c.reviewedAt).toLocaleString()].filter(Boolean).join(" · "),detail);
    if(c.evidence)ui("p",c.evidence,detail);
    for(const [label,value] of [["检查编号",c.check],["提交",c.commit],["核验 HEAD",c.proofHead!==c.commit&&c.proofHead],["检查树",c.tree]])if(value)ui("p",label+" "+value,detail);
  }
  if(d.permissions.includes("ask"))button(p,"任务问答",()=>{
    if(topic?.id!==w.id||topic?.revision!==w.revision)closeThread();
    topic={...addr,target:w.target};showThread(w,d);el("conversation").scrollIntoView();
    el(el("composer").hidden?"dismiss":"question").focus();
  });
  button(p,"整目标影响与控制",async()=>{
    const impact=await api("/impact",{...addr,target:w.target});
    const view=ui("section","",p);ui("h3",impact.title+" · 整目标影响预览",view);
    ui("p",impact.message,view);
    for(const member of impact.members)ui("p",[member.code,member.title,"版本 "+member.revision,member.status,
      member.target,"前置 "+(member.dependsOn.join("、")||"无"),member.stopping?"正在停止，等待回执":member.inFlight?"存在执行器，停止结果待核实":"无已登记执行器",
      "排队或在途执行器 "+member.agents+" · 运行进程 "+member.processes+" · 待完成合并 "+member.merges,
      member.applying?"合并应用可能已发出，需主控核实":"",
      member.needsCheck?"执行结果待核实":"",member.costPending?"费用待核对":"","已计量 USD "+member.spent].filter(Boolean).join(" · "),view);
    for(const action of impact.actions||[])button(view,({pause:"暂停整个目标",resume:"恢复整个目标",cancel:"取消整个目标"})[action],()=>{
      if(confirm(impact.title+" · "+impact.members.length+" 项 · "+({pause:"暂停新派发并请求停止在途动作",resume:"重新核对全部成员授权后恢复",cancel:"取消全部未结束成员"})[action]+"。已发生的费用和改动保留，停止结果仍须核实。确认以上全部版本和影响？"))
        return send({op:"goalControl",...addr,target:w.target,action,ticket:impact.ticket,revisions:impact.revisions,confirmed:true});
    });
  });
  if(w.closed)return p;
  if(!w.paused&&!w.accepted&&w.ready&&!w.agent&&target.ready&&w.budget&&w.budget<=d.maxUsd&&d.permissions.includes("accept"))
    button(p,"确认接单",()=>{if(confirm("确认 "+target.label+" 接手第 "+w.revision+" 版？不会启动执行器。更换材料需先修订。"))return act("accept",{target:w.target})});
  if(d.permissions.includes("control")){
    if(!w.paused)button(p,"暂停",()=>act("pause"));
    else if(!w.blocked&&target.ready&&!w.needsCheck&&!w.costPending)button(p,"恢复",()=>{if(confirm("重新检查授权后恢复此版本？"))return act("resume")});
    button(p,"取消任务",()=>{if(confirm("将停止此任务，已发生的费用和改动无法撤回。继续？"))return act("cancel")});
  }
  if(w.canAmend&&target.ready&&w.paused&&!w.closed)button(p,"只改任务要求",()=>{
    const description=prompt("请填写完整的新要求。保留原验收条件、检查规则和全部步骤。")?.trim();
    if(description&&confirm(w.title+" · 第 "+w.revision+" 版。新要求："+description+"。保存后仍暂停，执行进度和验收结论将重置。确认修改？"))
      return act("amend",{description});
  });
  if(!w.onController&&!w.lockedRules&&!w.recoveryPending&&w.paused&&target.ready&&d.permissions.includes("revise"))button(p,"修改计划",()=>{
    const description=prompt("新的任务要求");if(!description)return;
    const criteria=prompt("新的验收条件，用 | 分隔",w.criteria.map(c=>c.title).join("|"));
    if(criteria&&confirm((steps.length?"保留步骤并重置执行进度。":"")+"保存新版本并清空原有验收结论？"))return act("revise",{description,criteria:criteria.split("|")});
  });
  if(w.canStructure&&w.paused&&target.ready)button(p,"修改步骤、依赖与验收规则",()=>{
    const form=ui("section","",p);ui("h3","完整结构修订 · 第 "+w.revision+" 版",form);
    ui("p","保存后仍暂停，原执行、批准和验收记录需按新版重新核对。依赖用前面步骤的序号；删除规则必须在预览中明确确认。",form);
    const field=(title,value)=>{const label=ui("label",title,form),input=ui("textarea","",label);input.rows=4;input.value=value;return input};
    const nl=String.fromCharCode(10);
    const description=field("完整任务要求",w.description||"");
    const plan=field("全部步骤：每行 执行或审查 | 标题 | 前置序号（逗号分隔，无则 -）；无步骤填写 无",steps.length?steps.map(s=>[s.kind==="review"?"审查":"执行",s.title,s.dependsOn.map(id=>steps.findIndex(x=>x.id===id)+1).join(",")||"-"].join(" | ")).join(nl):"无");
    const checks=field("全部验收：每行 标题 | 指定检查（无则 -） | 适用条件（无则 -）",w.criteria.map(c=>[c.title,c.rule?.checkName||"-",c.rule?.applicableWhen||"-"].join(" | ")).join(nl));
    const preview=ui("div","",form);
    button(form,"预览完整修订",()=>{
      preview.replaceChildren();
      const rows=value=>value.trim().split(nl).map(line=>line.split("|").map(part=>part.trim()));
      const planRows=plan.value.trim()==="无"?[]:rows(plan.value),criteriaRows=rows(checks.value);
      if(planRows.some(row=>row.length!==3||!["执行","审查"].includes(row[0])||!row[1]||!row[2])||criteriaRows.some(row=>row.length!==3||row.some(v=>!v)))return alert("请完整填写每行三栏。");
      const payload={description:description.value.trim(),steps:planRows.map(row=>({title:row[1],kind:row[0]==="审查"?"review":"execute",dependsOn:row[2]==="-"?[]:row[2].split(",").map(n=>Number(n.trim())-1)})),
        criteria:criteriaRows.map(row=>row[0]),criterionRules:criteriaRows.map(row=>({...row[1]!=="-"&&{checkName:row[1]},...row[2]!=="-"&&{applicableWhen:row[2]}}))};
      if(!payload.description||payload.steps.some((s,i)=>new Set(s.dependsOn).size!==s.dependsOn.length||s.dependsOn.some(n=>!Number.isInteger(n)||n<0||n>=i)))return alert("填写完整要求；前置序号只能指向前面的步骤且不能重复。");
      ui("p","原要求 · "+(w.description||""),preview);ui("p","新要求 · "+payload.description,preview);
      for(const s of steps)ui("p","原步骤 · "+s.title+" · "+s.kind+" · 前置 "+(s.dependsOn.join(",")||"无"),preview);
      for(const c of w.criteria)ui("p","原验收 · "+c.title+" · 检查 "+(c.rule?.checkName||"无")+" · 条件 "+(c.rule?.applicableWhen||"无"),preview);
      for(const [i,s] of payload.steps.entries())ui("p","新步骤 "+(i+1)+" · "+s.title+" · "+s.kind+" · 前置 "+(s.dependsOn.map(n=>n+1).join(",")||"无"),preview);
      for(const [i,title] of payload.criteria.entries())ui("p","新验收 · "+title+" · 检查 "+(payload.criterionRules[i].checkName||"无")+" · 条件 "+(payload.criterionRules[i].applicableWhen||"无"),preview);
      button(preview,"保存完整结构修订",()=>{if(confirm(w.title+" · 第 "+w.revision+" 版，确认完整替换步骤、依赖和验收规则？旧版本操作将失效，保存后仍暂停。"))return act("structure",payload)});
    });
    button(form,"放弃此草稿",()=>form.remove());description.focus();
  });
  if(w.canDispatch&&!w.onController&&!w.paused&&w.ready&&!w.strict&&target.ready&&w.ownerReady!==false&&!w.needsCheck&&!w.costPending&&w.budget&&w.budget<=d.maxUsd&&d.permissions.includes("request"))
    for(const step of steps.length?steps.filter(s=>s.dispatch):w.agent?[]:[null])
    for(const r of target.runtimes)for(const write of target.canWrite&&(!step||step.write)?[false,true]:[false])button(p,(step?step.id+" · "+step.title+" · ":"")+(write?"申请工作区写入 · ":"申请只读派发 · ")+r.name,()=>{
      const amount=w.reserve?prompt("本次预留金额（美元），实际费用可能更高。"):null;
      if(w.reserve&&amount===null)return;
      const reserveUsd=w.reserve?Number(amount):undefined;
      if(w.reserve&&!(reserveUsd>0&&reserveUsd<=w.budget))return alert("请填写不超过本单预算的正数。");
      if(confirm((step?"仅本步 "+step.id+" · "+step.title+"。":"")+"由 "+d.label+" 调度，在 "+target.label+(write?" 允许修改项目工作区，执行器断网。预算 USD ":" 仅以只读、执行器断网方式执行。预算 USD ")+w.budget+(w.reserve?"，预留 USD "+reserveUsd:"")+"，需本人独立核验。"))return act("request",{runtime:r.id,reserveUsd,stepId:step?.id,...(write?{preset:"workspace_write"}:{})});
    });
  return p;
}
function filterOrders(){
  const query=el("search").value.trim().toLowerCase(),filter=el("filter").value;
  let visible=0;
  for(const view of orderViews.values()){
    const show=view.search.includes(query)&&(filter==="all"||view[filter]);
    view.element.hidden=!show;
    if(show)visible++;
  }
  const start=windowInfo?.offset||0,more=!!windowInfo?.more;
  const count=start||more?"可见任务 · 第 "+(1+Math.floor(start/windowInfo.size))+" 页 · 本页 "+visible+" 项":"可见任务 · "+visible;
  if(el("count").textContent!==count)text("count",count);
  el("pager").hidden=!start&&!more;el("prev").disabled=!start;el("next").disabled=!more;
  el("reset").hidden=!query&&filter==="all";
  el("empty").hidden=!!visible;
  if(!visible)text("empty",start?"此页已无任务，请返回上一页。":query||filter!=="all"?"没有符合条件的任务，请检查短号或筛选范围。":"当前授权范围内没有任务。");
}
function resetFilters(){offset=0;el("search").value="";el("filter").value="all";filterOrders()}
function applyFilters(){
  ++seq;cancelScan();
  offset=0;filterOrders();clearTimeout(refreshFilter);
  refreshFilter=setTimeout(()=>{if(deviceId&&!busy)sync()},300);
}
// Browser commands only use the latest authorised page and existing controls.
// They never become natural-language intents or model prompts.
let commandData=null,commandRows=[],commandIndex=0,commandDismissed="";
function closeCommands(){
  el("commandOptions").replaceChildren();el("commandOptions").hidden=true;
  el("plainInput").setAttribute("aria-expanded","false");el("plainInput").removeAttribute("aria-activedescendant");
  el("commandHint").hidden=true;commandRows=[];
}
function commandCatalog(){
  if(!commandData)return [];
  const p=commandData.permissions,items=[
    {name:"help",label:"查看本设备命令说明"},{name:"tasks",label:"查找获准任务",arg:"任务名或短号"},
    {name:"status",label:"查看任务状态与费用",arg:"任务短号"},{name:"open",label:"定位任务卡",arg:"任务短号"},
    {name:"evidence",label:"定位任务验收依据",arg:"任务短号"},{name:"dots",label:"查看获准负责人和范围"}
  ];
  if(p.includes("inbox"))items.push({name:"inbox",label:"定位本人待办与审批"});
  if(commandData.canPlan||p.includes("create"))items.push(
    {name:"new",label:"打开规划与登记草稿"},{name:"use",label:"选择本页新任务目标",arg:"目标标识"},
    {name:"default",label:"确认保存新任务默认目标",arg:"目标标识"});
  if(p.includes("control"))for(const [name,label] of [["pause","暂停"],["resume","恢复"],["cancel","取消"]])
    items.push({name,label:"定位任务，再在原卡确认"+label,arg:"任务短号"});
  return items;
}
function syncCommands(d){
  commandData=d?{permissions:[...d.permissions],canPlan:!!d.canPlan,page:d.page,
    orders:d.orders.map(w=>({code:w.code,title:w.title})),
    targets:d.targets.map(t=>({id:t.id,label:t.label,ready:t.ready,selectable:t.selectable}))}:null;
  renderCommands();
}
function commandSelection(follow=false){
  const nodes=el("commandOptions").children;
  for(let i=0;i<nodes.length;i++)nodes[i].setAttribute("aria-selected",String(i===commandIndex));
  const active=nodes[commandIndex];
  if(active){el("plainInput").setAttribute("aria-activedescendant",active.id);if(follow)active.scrollIntoView({block:"nearest"});}
}
function commandTargetKey(target){
  let size=12;
  while(size<target.id.length&&commandData.targets.some(other=>other.id!==target.id&&other.id.startsWith(target.id.slice(0,size))))size++;
  return target.id.slice(0,size);
}
function chooseCommand(index){
  const row=commandRows[index];if(!row||!online||busy)return;
  el("plainInput").value=row.value;commandDismissed="";++plainRequest;plainContext=null;
  el("plainPreview").replaceChildren();text("plainNotice","已填入本页命令，尚未执行。请核对参数后点「查任务或填入草稿」。");
  el("plainInput").focus();renderCommands();
}
function renderCommands(){
  const value=el("plainInput").value.trimStart();closeCommands();
  if(!online||busy||!commandData||!value.startsWith("/")||value===commandDismissed)return;
  const match=/^\\/([^\\s/]*)(?:[ \\t]+([^\\r\\n]*))?$/.exec(value);
  if(!match)return;
  const name=match[1].toLowerCase(),arg=match[2],catalog=commandCatalog();
  const item=catalog.find(c=>c.name===name);
  if(arg!==undefined&&item?.arg){
    const query=arg.trim().toLowerCase();
    if(name==="use"||name==="default"){
      commandRows=commandData.targets.filter(t=>t.ready&&t.selectable&&(t.id.startsWith(query)||t.label.toLowerCase().includes(query)))
        .slice(0,8).map(t=>({value:"/"+name+" "+commandTargetKey(t),label:t.label+" · "+commandTargetKey(t)}));
      text("commandHint","仅列出当前获准且可选择的目标；同名项请核对负责人、项目和执行机。");
    }else{
      commandRows=commandData.orders.filter(w=>[w.code,w.title].join(" ").toLowerCase().includes(query))
        .slice(0,8).map(w=>({value:"/"+name+" "+w.code,label:w.code+" · "+w.title}));
      text("commandHint","参数仅提示本页获准任务。"+(commandData.page?.more||commandData.page?.offset?"当前页不是完整范围。":"")+"可直接输入其他任务名或短号再查找；编号不授予权限。");
    }
  }else{
    commandRows=catalog.filter(c=>c.name.includes(name)||c.label.includes(name)).map(c=>({
      value:"/"+c.name+(c.arg?" ":""),label:"/"+c.name+(c.arg?" · "+c.arg:"")+" — "+c.label}));
    text("commandHint",commandRows.length?"选择只填入命令。任务控制仍需在原卡核对并确认。":"没有匹配的本页命令。可输入 /help；私聊或本机专用命令不会发送。");
  }
  el("commandHint").hidden=false;
  const list=el("commandOptions");
  commandRows.forEach((row,index)=>{
    const node=ui("div",row.label,list);node.id="command-option-"+index;node.setAttribute("role","option");
    node.onclick=()=>chooseCommand(index);
  });
  list.hidden=!commandRows.length;el("plainInput").setAttribute("aria-expanded",String(!!commandRows.length));
  commandIndex=Math.min(commandIndex,Math.max(0,commandRows.length-1));commandSelection();
}
function commandKey(event){
  if(event.isComposing||event.keyCode===229)return;
  if(event.key==="Escape"){
    commandDismissed=el("plainInput").value.trimStart();closeCommands();return;
  }
  if(!commandRows.length||el("commandOptions").hidden||busy||!online)return;
  if(event.key==="ArrowDown"||event.key==="ArrowUp"){
    event.preventDefault();commandIndex=(commandIndex+(event.key==="ArrowDown"?1:-1)+commandRows.length)%commandRows.length;commandSelection(true);
  }else if((event.key==="Tab"&&!event.shiftKey)||event.key==="Enter"){
    event.preventDefault();chooseCommand(commandIndex);
  }
}
async function runLocalCommand(value){
  if(!value.startsWith("/"))return false;
  const note=t=>text("plainNotice",t),match=/^\\/([a-z]+)(?:[ \\t]+([^\\r\\n]*))?$/i.exec(value);
  const item=match&&commandCatalog().find(c=>c.name===match[1].toLowerCase());
  if(!item){note("此命令在本页不可用。输入 /help 查看当前授权操作；原文已保留，未发送。");return true;}
  const arg=(match[2]||"").trim();
  if(arg.length>256||arg&&!item.arg){note("请核对命令参数；原文已保留，未发送。");return true;}
  closeCommands();commandDismissed=value;
  const focus=id=>{el(id).scrollIntoView({block:"center"});el(id).focus();};
  if(item.name==="help"){
    note(commandCatalog().map(c=>"/"+c.name+" · "+c.label).join("；")+"。命令只打开本页入口；写操作仍须单独确认。");
  }else if(item.name==="dots"){
    note(commandData.targets.length?commandData.targets.map(t=>t.label+(t.ready?"":" · 目标离线")).join("；"):"当前没有获准负责人和目标。");
  }else if(item.name==="inbox"){
    el("inbox").tabIndex=-1;focus("inbox");note("已定位本设备获准的本人待办；这里只显示本设备可处理的请求。找不到时，请回主控「收件箱」查看等待处理的原始请求。");
  }else if(["new","use","default"].includes(item.name)){
    el("new").querySelector("details").open=true;
    if(arg){
      const targets=commandData.targets.filter(t=>t.ready&&t.selectable&&t.id.startsWith(arg));
      if(targets.length!==1){note("目标不唯一或已不可用，请重新选取参数。未切换或保存。");return true;}
      selectTarget(targets[0].id);
      if(currentTarget!==targets[0].id){note("已保留原目标和草稿。");return true;}
      if(item.name==="default")await savePreference(currentTarget);
    }
    focus("target");note(item.name==="default"&&!arg?"请选择目标，再点「设为新任务默认目标」并确认。":"已打开新任务入口。已有任务与问答仍属于原负责人；登记和规划须另行确认。");
  }else{
    el("search").value=arg;el("filter").value="all";applyFilters();focus("search");
    note(["pause","resume","cancel"].includes(item.name)?"只查找任务，尚未控制。请核对原卡的负责人、编号和版本，再使用对应按钮单独确认。":item.name==="evidence"?"请在匹配任务卡展开验收依据；未登记证据不能据此认定通过。":"请在下方核对匹配任务。重名或短号重复时核对完整编号、负责人和执行机。");
  }
  return true;
}
el("plainInput").onkeydown=commandKey;
// End browser command controller.
async function previewNatural(value,current,chosen){
  const source=deviceId,request=++plainRequest;
  const result=await api("/intent",{preview:true,text:value,...(current?{current}:{}),...(chosen?{chosen:true}:{})});
  if(source!==deviceId||request!==plainRequest||busy||!online||el("plainInput").value.trim()!==value)return null;
  if(result.kind==="operation")showNatural(result,value,source,request);
  return result;
}
function showNatural(result,value,source,request){
  const p=el("plainPreview");p.replaceChildren();text("plainNotice",result.message);
  const valid=()=>source===deviceId&&request===plainRequest&&online&&!busy&&el("plainInput").value.trim()===value;
  const {operation,view}=result,w=view.orders.find(w=>w.id===result.selected);
  if(!w){
    for(const item of view.orders)button(p,item.code+" · "+item.title+" · 第 "+item.revision+" 版",()=>{
      if(valid())return previewNatural(value,{id:item.id,revision:item.revision,target:item.target},true);
    });
    if(view.page?.more)ui("p","还有更多获准候选。可补充任务名或短号缩小范围；当前页不会被视为完整范围。",p);
    return;
  }
  plainContext={id:w.id,revision:w.revision,target:w.target};
  const target=view.targets.find(t=>t.id===w.target),addr={id:w.id,revision:w.revision};
  ui("h3",w.code+" · "+w.title+" · 第 "+w.revision+" 版",p);
  ui("p",target.label+" · "+(w.paused?"暂停":w.status)+" · 已计量 USD "+w.spent+" · 预算 USD "+(w.budget??"未设"),p);
  if(w.needsCheck||w.costPending)ui("p","执行收尾或费用待核实，不能据此认定已停止。",p);
  ui("p","本次输入 · "+value,p);
  for(const c of w.criteria){ui("p",c.status+" · "+c.title,p);if(operation.action==="evidence"&&c.evidence)ui("p",c.evidence,p);}
  const execute=async(op,more={})=>{if(valid())await send({...addr,op,...more});};
  if(operation.action==="status"||operation.action==="evidence")return;
  if(operation.whole){
    button(p,"核对整个目标的完整影响",async()=>{
      if(!valid())return;
      const impact=await api("/impact",{...addr,target:w.target});if(!valid())return;
      const preview=ui("section","",p);ui("p",impact.message,preview);
      for(const m of impact.members)ui("p",[m.code,m.title,"第 "+m.revision+" 版",m.status,m.target,"前置 "+(m.dependsOn.join("、")||"无"),m.inFlight?"有在途执行，停止结果待核实":"无已登记在途执行"].join(" · "),preview);
      if(impact.actions.includes(operation.action))button(preview,"确认"+({pause:"暂停",resume:"恢复",cancel:"取消"})[operation.action]+"整个目标",()=>{
        if(valid()&&confirm(impact.title+" · "+impact.members.length+" 项。确认以上全部成员、版本和影响？已发生费用与改动保留，恢复不重派。"))
          return send({op:"goalControl",...addr,target:w.target,action:operation.action,ticket:impact.ticket,revisions:impact.revisions,confirmed:true});
      });
    });return;
  }
  if(w.closed)return void ui("p","任务已结束，请重新选择。",p);
  if(operation.action==="change"){
    if(operation.reason==="assignment"||operation.reason==="addition")return void ui("p","本次包含改派或追加，请在主控核对新负责人或依赖范围。原任务和原文仍保留，未执行操作。",p);
    if(!view.permissions.includes("revise"))return void ui("p","本设备没有修订权限。",p);
    if(!w.paused){
      if(!view.permissions.includes("control"))return void ui("p","请由获准设备先暂停原单。",p);
      ui("p","先冻结旧动作并请求停止。暂停回执明确后，再核对新要求；此处尚未保存修订。",p);
      button(p,"确认暂停原单并继续预览",async()=>{
        if(!valid()||!confirm(w.title+" · 第 "+w.revision+" 版。先暂停原单？在途动作仍需核实。"))return;
        await execute("pause");if(source!==deviceId||!online||el("plainInput").value.trim()!==value)return;
        const fresh=await api("/orders",{offset:0,query:w.id,filter:"all"});
        const row=fresh.orders.find(row=>row.id===w.id&&row.paused&&row.revision===w.revision+1);
        if(row)return previewNatural(value,{id:row.id,revision:row.revision,target:row.target},true);
        text("plainNotice","暂停尚未核实，请先查原命令回执。未保存修订。");
      });return;
    }
    if(!w.canAmend||!target.ready)return void ui("p","当前轮次、步骤权限或执行机仍需核对，请在主控处理。",p);
    ui("p","原要求 · "+w.description,p);
    const draft=ui("textarea","",ui("label","完整的新要求（请保留仍适用的限制）",p));draft.value=operation.text;draft.maxLength=4000;
    ui("p","保留全部步骤、依赖、验收项、指定检查和适用条件。旧执行与验收结论需重新核对，保存后仍暂停。",p);
    button(p,"确认保存要求修订",()=>{const description=draft.value.trim();if(valid()&&description&&confirm(w.title+" · 第 "+w.revision+" 版。新要求："+description+"。保留原规则和步骤，保存后仍暂停？"))return execute("amend",{description});});return;
  }
  if(!view.permissions.includes("control"))return void ui("p","本设备没有任务控制权限。",p);
  if(operation.action==="pause"){
    if(w.paused)return void ui("p","当前记录已暂停新执行；在途动作仍需核实。",p);
    button(p,"确认暂停本项",()=>{if(valid()&&confirm(w.title+" · 第 "+w.revision+" 版。冻结新动作并请求停止在途执行？"))return execute("pause");});
  }else if(operation.action==="resume"){
    if(w.paused&&!w.blocked&&target.ready&&!w.needsCheck&&!w.costPending)button(p,"确认恢复本项",()=>{if(valid()&&confirm(w.title+" · 第 "+w.revision+" 版。重新核权后恢复，不自动重派执行器？"))return execute("resume");});
    else ui("p","当前不能恢复，请核对暂停、前置依赖、执行收尾和费用。",p);
  }else if(operation.action==="cancel"){
    if(result.canCancel)button(p,"确认取消本项",()=>{if(valid()&&confirm(w.title+" · 第 "+w.revision+" 版。仅取消本项，已发生的费用和改动保留？"))return execute("cancel");});
    else ui("p","取消涉及其他成员或依赖，请在主控核对完整范围，未扩大作用范围。",p);
  }
}
el("plainClear").onclick=clearPlain;
el("plainInput").oninput=()=>{++plainRequest;plainContext=null;commandDismissed="";commandIndex=0;el("plainPreview").replaceChildren();text("plainNotice","");renderCommands()};
el("plainGo").onclick=guard(async()=>{
  const source=deviceId,value=el("plainInput").value.trim();
  if(!source||busy||!online||!value)return;
  if(value.startsWith("/")){await runLocalCommand(value);return;}
  const result=await previewNatural(value,plainContext||topic);
  if(!result||result.kind==="operation")return;
  if(deviceId!==source||busy||!online||el("plainInput").value.trim()!==value)return;
  const note=message=>text("plainNotice",message);
  if(result.kind==="clarify"&&result.explanation)return note(result.explanation);
  if(result.kind==="status"||result.kind==="evidence"){
    el("search").value=result.search;el("filter").value="all";applyFilters();el("search").focus();
    return note("请在下方核对匹配任务的状态、费用及验收记录。");
  }
  if(result.kind==="config")return note(result.intent==="help"?
    "轻量助手在主控「设置 → Dot 与智能体 → 外部智能体 → 轻量助手 → 更多设置」。核对供应商、模型和启用条件；本端不修改配置。其他配置可在主控设置搜索中定位。":
    "请回主控设置核对具体对象、字段和差异，再逐次独立批准。这里未修改配置、未创建任务，也未调用模型。");
  const create=result.kind==="proposal"||result.kind==="create",ask=result.kind==="answer"||result.kind==="query";
  if(!create&&!ask){
    if(result.kind==="pause"||result.kind==="change"){
      note("尚未暂停或修改。请在任务列表核对范围并使用对应操作，紧急情况可在主控停止。");
      el("search").focus();return;
    }
    return note("请明确要查询或交办的内容。审批请打开待办，配置请在主控处理。");
  }
  const section=el(create?"new":"privateChat");
  if(section.hidden)return note("此设备没有可用的对应入口。请在主控确认权限。");
  const draft=el(create?(el("planner").hidden?"description":"prompt"):"chatInput");
  section.querySelector("details").open=true;
  if(draft.value&&draft.value!==value)return note("已有草稿，未覆盖。请先处理原有内容。");
  if(!create&&el("chatMode").value!=="once")return note("请先确认临时问答的上下文，或改为只问一次。");
  if(create&&(el("proposal").childElementCount||["name","description","criteria","budget","prompt"].some(id=>el(id).value&&id!==draft.id)))
    return note("已有规划或登记内容，未混入新需求。");
  draft.value=value;el("plainInput").value="";draft.focus();
  note(create?"已填入草稿。请核对目标、禁止事项与费用，再确认。":result.contextNeeded?"已填入独立问答，本次只发送当前输入。若需上轮内容，请在临时追问中明确选择上下文，再确认费用。":"已填入独立问答。请核对所选 Dot，再确认费用。");
  if(!create)await el("chatSend").onclick();
});
el("search").oninput=el("filter").onchange=applyFilters;
el("cancelFilter").onclick=()=>{
  ++seq;cancelScan();clearTimeout(refreshFilter);resetFilters();
  el("search").focus();return sync();
};
el("reset").onclick=()=>{resetFilters();applyFilters();el("search").focus()};
function turnPage(step){
  if(!windowInfo||busy)return;
  offset=Math.max(0,windowInfo.offset+step*windowInfo.size);
  return sync();
}
el("prev").onclick=()=>turnPage(-1);
el("next").onclick=()=>turnPage(1);
function syncOrders(d){
  const list=el("orders"),focused=document.activeElement,order=focused?.closest("[data-order]")?.dataset.order;
  const targets=new Map(d.targets.map(t=>[t.id,t]));
  if(plainContext){const fresh=d.orders.find(w=>w.id===plainContext.id&&w.target===plainContext.target);if(fresh)plainContext={id:fresh.id,revision:fresh.revision,target:fresh.target};}
  const remaining=new Set(orderViews.keys());
  let index=0;
  for(const w of d.orders){
    remaining.delete(w.id);
    const target=targets.get(w.target);
    // 卡片只保留授权的当前任务和对应的目标，避免长期开着的页面持有旧快照。
    const context={label:d.label,permissions:d.permissions,maxUsd:d.maxUsd,targets:[target]};
    const key=JSON.stringify([d.instance,d.deviceId,w.target,w.revision]);
    const stamp=JSON.stringify([key,context,w]);
    let view=orderViews.get(w.id);
    if(view?.stamp!==stamp){
      const element=card(w,context);
      if(view?.key===key){
        const opened=new Set(Array.from(view.element.querySelectorAll("details[open]"),n=>n.dataset.criterion));
        for(const detail of element.querySelectorAll("details"))detail.open=opened.has(detail.dataset.criterion);
      }
      view?.element.remove();
      view={element,key,stamp,search:[w.code,w.id,w.title,w.source,target.label].join(" ").toLowerCase(),
        active:!w.closed,paused:w.paused&&!w.closed,check:w.needsCheck||w.costPending||!target.ready};
      orderViews.set(w.id,view);
    }
    const next=list.children[index++];
    if(next!==view.element)list.insertBefore(view.element,next||null);
  }
  for(const id of remaining){orderViews.get(id).element.remove();orderViews.delete(id)}
  filterOrders();
  if(order){
    const section=orderViews.get(order)?.element;
    // 保留原节点的焦点。变更后只定位标题，不把焦点转交给替换后的操作。
    const next=!section||section.hidden?el("search"):section.contains(focused)?focused:section.querySelector("h2");
    if(document.activeElement!==next)next.focus({preventScroll:true});
  }
}
function pending(r,d){
  const p=ui("section","",el("inbox"));
  const label=d.targets.find(t=>t.id===r.target).label;
  ui("small","待本人处理 · "+label+" · "+r.id+" · 版本 "+r.revision+" · 预算 USD "+r.budget,p);
  ui("h2",r.title,p);ui("p",r.summary,p);
  const respond=(choice,text)=>send({op:"respond",id:r.id,revision:r.revision,request:r.request,ticket:r.ticket,choice,text});
  if(r.approval){
    button(p,r.needsVerification?"验证后允许原派发":"允许本次只读派发",()=>{if(confirm(label+" · "+r.title+" · "+r.summary+" · "+(r.needsVerification?"申请独立本人验证，批准原派发？":"允许本次断网只读派发？")+"可能产生费用。"))return respond("approve")});
    button(p,"拒绝本次派发",()=>{if(confirm("拒绝派发 "+r.title+"？"))return respond("reject")});
  }else{
    const answer=ui("textarea","",ui("label","回答当前执行器的问题",p));
    answer.rows=4;answer.maxLength=1500;answer.autocomplete="off";
    ui("small","多题请按顺序分行作答，每行以 q0、q1 等编号开头。请勿填写密钥、口令或验证码。",p);
    button(p,"回答本次问题",()=>{
      const value=answer.value.trim();
      if(!value)return setNotice("请填写本次回答。");
      if(confirm("向 "+label+" 的当前执行器提交此回答？"))return respond("answer",value);
    });
  }
  return p;
}
function syncInbox(d){
  el("inboxScope").hidden=!d.permissions.includes("inbox");
  const remaining=new Set(pendingViews.keys());
  for(const r of d.inbox||[]){
    const {ticket,...card}=r;
    const key=JSON.stringify([d.instance,d.deviceId,d.targets.find(t=>t.id===r.target)?.label,card]);
    const existing=pendingViews.get(key);
    if(existing)existing.request.ticket=ticket;
    else pendingViews.set(key,{request:r,element:pending(r,d)});
    remaining.delete(key);
  }
  for(const key of remaining){
    pendingViews.get(key).element.remove();
    pendingViews.delete(key);
  }
}
const dotState=state=>({idle:"空闲",running:"工作中",paused:"已暂停",error:"异常",context_full:"上下文已满"})[state]||"状态未知";
function showSelection(){
  const current=el("target").selectedOptions[0];
  const saved=Array.from(el("target").options).find(o=>o.value===preferred&&!o.disabled);
  text("selection",currentTarget?"当前 · "+current.textContent:"请为本次任务明确选择目标。");
  text("preferred",preferred&&saved?"默认 · "+saved.textContent:"尚未设置默认目标。");
  el("saveTarget").disabled=!currentTarget||currentTarget===preferred;
  el("useTarget").disabled=!preferred||currentTarget===preferred;
  el("forgetTarget").disabled=!preferred;
}
function selectTarget(next){
  const target=el("target");
  if(next===currentTarget)return;
  const dirty=el("proposal").childElementCount||["name","description","criteria","budget","prompt"].some(id=>el(id).value);
  if(dirty&&!confirm("切换目标会清空尚未提交的规划与登记草稿。继续？")){
    target.value=currentTarget;return;
  }
  clearDraft();currentTarget=next;target.value=next;showSelection();
}
async function savePreference(value){
  if(busy||!online)return;
  if(value&&!confirm("只在本次设备配对内，将 "+el("target").selectedOptions[0].textContent+" 设为新任务默认目标？"))return;
  ++seq;busy=true;lock();
  try{await api("/preference",{target:value});setNotice(value?"已保存新任务默认目标。":"已清除首选，当前选择不变。")}
  finally{busy=false;await sync();lock()}
}
el("target").onchange=()=>selectTarget(el("target").value);
el("saveTarget").onclick=guard(()=>savePreference(currentTarget));
el("forgetTarget").onclick=guard(()=>savePreference(null));
el("useTarget").onclick=()=>{if(preferred)selectTarget(preferred)};
async function sync(){
  clearTimeout(refreshFilter);
  const ticket=++seq;
  try{
    const d=await fetchPage();
    if(seq!==ticket)return;
    if(instance&&instance!==d.instance){closeThread();clearDraft();if(ids().length)setNotice("主控入口已重启。原操作请在主控核查，不能据此认定已停止。")}
    const first=instance!==d.instance||deviceId!==d.deviceId;
    const resume=first?reference("consoleThread"):null;
    if(first){clearPlain();resetFilters();closeThread();clearDraft();currentTarget="";targetView=""}
    deviceId=d.deviceId;clearTimeout(expiry);expiry=setTimeout(pairing,Math.max(0,d.expires-d.at));
    const grant=JSON.stringify([d.instance,d.deviceId,d.permissions,d.targets.map(t=>t.id),d.maxUsd,d.expires,d.chatDots]);
    if(answerGrant&&answerGrant!==grant){++answerEpoch;++chatWindowRequest;clearTimeout(answerTimer);text("chatReply","");}
    answerGrant=grant;
    el("check").hidden=!ids().length;
    instance=d.instance;last=new Date(d.at).toLocaleTimeString();
    el("join").hidden=true;el("console").hidden=false;
    text("title",d.label);text("connection",d.device+" · "+d.deviceId.slice(0,8)+" · 在线 · "+last+" 同步 · "+(d.permissions.length?"受限操作":"只读")+" · "+new Date(d.expires).toLocaleString()+" 到期");
    const target=el("target");
    const eligible=id=>d.targets.some(t=>t.id===id&&t.ready&&t.selectable);
    preferred=eligible(d.preferred)?d.preferred:"";
    if(first)currentTarget=preferred;
    if(d.preferenceLost)setNotice("默认目标已失效，请重新选择。");
    if(currentTarget&&!eligible(currentTarget)){
      clearDraft();currentTarget="";setNotice("当前目标或负责人已不可用，已清空登记草稿，请重新选择。");
    }
    const options=JSON.stringify(d.targets.map(t=>[t.ready,t.selectable,t.id,t.label]));
    if(options!==targetView){
      target.replaceChildren();if(targetView)el("proposal").replaceChildren();
      ui("option","请选择执行目标",target).value="";
      for(const t of d.targets){
        const o=ui("option","",target);o.value=t.id;o.disabled=!t.ready||!t.selectable;
      }
      target.value=currentTarget;targetView=options;
    }
    d.targets.forEach((t,i)=>{
      const o=target.options[i+1],label=t.label+" · 负责人"+dotState(t.dotStatus)+(t.ready?"":" · 目标离线");
      if(o.textContent!==label)o.textContent=label;
    });
    showSelection();
    el("budget").max=String(d.maxUsd);
    const chatOptions=d.chatDots||[], chat=el("chatDot"), answerRef=reference("consoleAnswer"),
      restoringAnswer=first&&answerRef?.instance===instance&&answerRef?.device===deviceId,
      previous=restoringAnswer?answerRef.ticket:chat.value;
    el("privateChat").hidden=!chatOptions.length;
    if(JSON.stringify(chatOptions)!==chat.dataset.key){
      chat.replaceChildren();chat.dataset.key=JSON.stringify(chatOptions);
      for(const opt of chatOptions){const item=ui("option",opt.label,chat);item.value=opt.ticket}
      if(chatOptions.some(opt=>opt.ticket===previous))chat.value=previous;
      else clearChat();
    }
    el("registration").hidden=!d.permissions.includes("create");el("planner").hidden=!d.canPlan;
    if(!d.canPlan)el("proposal").replaceChildren();
    el("new").hidden=el("registration").hidden&&!d.canPlan;
    el("continuations").hidden=!d.permissions.includes("create")||!d.permissions.includes("plan")||!d.canPlan;
    syncVerification(d);syncInbox(d);syncDotControls(d);
    remoteActivity(d);
    windowInfo=d.page;
    syncOrders(d);
    if(topic){
      const w=(d.pinned?[...d.orders,d.pinned]:d.orders).find(w=>w.id===topic.id&&w.target===topic.target&&w.revision===topic.revision);
      if(w&&d.permissions.includes("ask"))showThread(w,d);
      else{closeThread();setNotice("任务版本或授权已变化，请重新选择。")}
    }
    online=true;lock();syncCommands(d);
    if(resume&&resume.instance===instance&&resume.device===deviceId)await continueOrder(resume.id);
    if(!busy)await recoverAnswer();
    if(chatLinked&&chatVersion&&!busy)await chatWindow("read");
  }catch(e){if(seq!==ticket)return;if(e.status===401)pairing();else offline()}
}
function ids(){return (sessionStorage.getItem("receipt")||"").split(",").filter(Boolean)}
function record(list){
  if(list.length)sessionStorage.setItem("receipt",list.join(","));else sessionStorage.removeItem("receipt");
  el("check").hidden=!list.length;
}
function discard(id){record(ids().filter(v=>v!==id))}
function showProposal(draft,proposal){
  if(draft.target!==el("target").value||el("planner").hidden)return setNotice("提案对应的目标已变化，未填入草稿。");
  el("new").querySelector("details").open=true;
  const p=el("proposal");p.replaceChildren();
  ui("h2",draft.title,p);ui("small","仅供规划，尚未建单。可补充需求后重新请求。",p);
  const global=draft.globalQuestions||draft.questions;
  const answerField=(q,parent)=>{const input=ui("textarea","",ui("label","待确认 · "+q,parent));input.maxLength=1000;input.rows=2;return input};
  const globalAnswers=global.map(q=>answerField(q,p));
  const fields=[];
  draft.items.forEach((item,i)=>{
    ui("h3",(i+1)+" · "+item.title,p);ui("p",item.description,p);
    if(item.dependsOn.length)ui("p","依赖交付项 "+item.dependsOn.map(n=>n+1).join("、"),p);
    const list=ui("ul","",p);for(const c of item.criteria)ui("li",c,list);
    if(!el("registration").hidden){
      const include=ui("input","",ui("label","登记本项（须同时选择前置项）",p));include.type="checkbox";include.checked=!(item.questions||[]).length&&!global.length;
      const answers=(item.questions||[]).map(q=>answerField(q,p));
      const target=ui("select","",ui("label","负责人、范围和执行机",p));
      for(const t of el("target").options)if(!t.disabled)ui("option",t.textContent,target).value=t.value;
      const budget=ui("input","",ui("label","本项预算（美元）",p));
      budget.type="number";budget.step="0.01";budget.min="0.01";budget.max=el("budget").max;
      fields.push({index:i,include,answers,target,budget});
    }
  });
  if(fields.length)button(p,"核对并登记所选交付项",()=>{
    const selected=fields.filter(f=>f.include.checked),indices=selected.map(f=>f.index);
    if(!selected.length||globalAnswers.some(a=>!a.value.trim())||selected.some(f=>!f.target.value||!f.budget.value||!f.budget.validity.valid||f.answers.some(a=>!a.value.trim())))return setNotice("请选择交付项，回答相关问题并填写预算。");
    if(selected.some(f=>draft.items[f.index].dependsOn.some(i=>!indices.includes(i))))return setNotice("请同时核对全部前置项；未澄清的前置项仍会阻塞后续。");
    const assignments=selected.map(f=>({index:f.index,answers:f.answers.map(a=>a.value.trim()),target:f.target.value,budget:Number(f.budget.value)}));
    const review=selected.map(f=>(f.index+1)+" · "+draft.items[f.index].title+" · "+f.target.selectedOptions[0].textContent+" · USD "+f.budget.value+f.answers.map(a=>"\\n本人补充 · "+a.value.trim()).join(""));
    if(confirm(review.join("\\n")+globalAnswers.map(a=>"\\n全局补充 · "+a.value.trim()).join("")+"\\n由原总 Dot 协调，只登记所选项。其余事项保留待办，请在主控按原目标追加并核对依赖。不会派发执行器。"))
      return send({op:"register",proposal,target:draft.target,answers:globalAnswers.map(a=>a.value.trim()),assignments});
  });
}
function outcome(r,id){
  const answer=reference("consoleAnswer");
  setNotice(r.state==="planning"&&answer?.id===id?"正在等待完整回答。可继续核对状态或停止原项，不会自动重复提问。":({accepted:"主控已受理，请核对最新任务状态。",pending:"待本人独立验证，请在主控或已登记通行密钥的本设备核验。",planning:"总 Dot 正在规划，请稍后核对原回执。",rejected:"主控已拒绝，请重新核对权限和版本。",unknown:"尚未确认送达，请查询原回执，不要重复提交。"})[r.state]);
  if(r.draft)showProposal(r.draft,id);
  if(r.remaining&&r.remaining.length){
    const p=el("proposal");p.replaceChildren();ui("h2","其余事项尚未登记",p);
    ui("p","原目标 "+(r.order||"")+"。可主动保存下面的结构化未办交付；不保存原消息、答案或审批。未保存的清单仅在当前回执保留。",p);
    for(const shared of [false,true])button(p,shared?"保存并允许其他获准本人端接续":"仅为本设备保存待办",()=>{
      if(confirm("保留这些未办交付、原序号和依赖七天。"+(shared?"允许当前获准查看完整目标并有登记和总 Dot 权限的本人端读取。":"仅限当前配对设备。重配对后不能沿用。")+"不会保存原聊天或审批，接续仍需再次核对。"))
        return continuationCall({action:"save",receipt:id,shared,confirmed:true});
    });
    for(const item of r.registered||[])ui("p","已登记原第 "+(item.index+1)+" 项 · "+item.order,p);
    for(const item of r.remaining){
      ui("h3",(item.index+1)+" · "+item.title,p);ui("p",item.description,p);ui("p","验收 · "+item.criteria.join("；"),p);
      ui("p","原前置项 · "+(item.dependsOn.map(i=>i+1).join("、")||"无"),p);
      for(const q of item.questions||[])ui("p","待确认 · "+q,p);
    }
    el("new").querySelector("details").open=true;
  }
  if(["accepted","rejected"].includes(r.state))discard(id)
}
async function continuationCall(action){
  if(!online||busy)return;
  const source=deviceId;++seq;busy=true;lock();
  try{
    const result=await api("/continuations",action);
    if(source!==deviceId)return;
    if(result.drafts)showContinuations(result.drafts);
    else if(result.continuation){showContinuation(result.continuation);setNotice(result.state==="accepted"?"本项已追加到原目标。未派发执行器。":"本项未追加，请重新核对。");}
    else if(result.items){showContinuation(result);setNotice("已重新核对当前权限和完整目标版本。");}
    else if(result.removed){el("continuationDetail").replaceChildren();el("continuationList").replaceChildren();setNotice("已删除保存的待办。");}
  }catch(e){if(e.status===401)pairing();else setNotice(e.status?e.message:"结果未知。重新查看保存的待办核对原操作，不要换编号重发。");}
  finally{busy=false;await sync();lock();}
}
function showContinuations(drafts){
  const list=el("continuationList");list.replaceChildren();el("continuationDetail").replaceChildren();
  if(!drafts.length)ui("p","当前授权下没有可恢复待办；旧版本或撤权的清单不会显示。",list);
  for(const d of drafts)button(list,d.title+" · 剩余 "+d.remaining+(d.busy?" · 原操作待核对":""),()=>continuationCall({action:"read",id:d.id}));
}
function showContinuation(d){
  const p=el("continuationDetail");p.replaceChildren();ui("h3",d.title+" · 原目标待办",p);
  ui("small","保存至 "+new Date(d.expires).toLocaleString()+" · "+d.goalId,p);
  if(d.busy){ui("p","原操作尚无确定回执；仅核对，不会重放。",p);button(p,"核对原追加结果",()=>continuationCall({action:"read",id:d.id}));return;}
  const answerField=(q,parent)=>{const input=ui("textarea","",ui("label","重新核对 · "+q,parent));input.maxLength=1000;input.rows=2;return input;};
  for(const [index,item] of d.items.entries()){
    if(item.registered){ui("p","原第 "+(index+1)+" 项已登记 · "+item.registered,p);continue;}
    const section=ui("section","",p);ui("h3","原第 "+(index+1)+" 项 · "+item.title,section);
    ui("p",item.description,section);ui("p","验收 · "+item.criteria.join("；"),section);
    ui("p","原前置项 · "+(item.dependsOn.map(i=>i+1).join("、")||"无"),section);
    if(item.dependsOn.some(i=>!d.items[i]?.registered)){ui("p","请先补办原前置项。",section);continue;}
    const globalAnswers=d.questions.map(q=>answerField(q,section)),answers=(item.questions||[]).map(q=>answerField(q,section));
    const target=ui("select","",ui("label","重新选择负责人、范围和执行机",section));
    for(const t of el("target").options)if(!t.disabled)ui("option",t.textContent,target).value=t.value;
    const budget=ui("input","",ui("label","本项预算（美元）",section));budget.type="number";budget.step="0.01";budget.min="0.01";budget.max=el("budget").max;
    button(section,"核对并追加原第 "+(index+1)+" 项",()=>{
      if(!target.value||!budget.value||!budget.validity.valid||[...answers,...globalAnswers].some(a=>!a.value.trim()))return setNotice("请选择范围，补充答案并填写预算。");
      const dependency=item.dependsOn.map(i=>"原第 "+(i+1)+" 项 → "+d.items[i].registered).join("；")||"无前置";
      if(confirm(item.title+" · "+target.selectedOptions[0].textContent+" · USD "+budget.value+"\\n"+dependency+"\\n追加到同一目标，由原总 Dot 协调。不会接单或派发，执行仍需单独批准。"))
        return continuationCall({action:"append",id:d.id,version:d.version,command:crypto.randomUUID(),index,target:target.value,budget:Number(budget.value),answers:answers.map(a=>a.value.trim()),globalAnswers:globalAnswers.map(a=>a.value.trim()),confirmed:true});
    });
  }
  button(p,"删除这份待办",()=>{if(confirm("只删除未登记清单，已经登记的任务保持原状。确认？"))return continuationCall({action:"remove",id:d.id,version:d.version});});
}
el("listContinuations").onclick=guard(()=>continuationCall({action:"list"}));
async function send(action){
  if(!online||busy)return;
  if(ids().length&&action.op!=="pause"&&!(action.op==="goalControl"&&action.action==="pause"))return setNotice("请先核对上次操作的回执，避免重复提交。在线时仍可单独请求暂停。");
  const id=crypto.randomUUID();record([...ids(),id]);
  if(action.op==="chat"){++answerEpoch;clearTimeout(answerTimer);saveReference("consoleAnswer",id,action.ticket);}
  const answer=action.op==="chat"?answerContext(id):null;
  ++seq;busy=true;lock();
  if(["chat","plan","ask"].includes(action.op))setNotice("正在等待主控"+(action.op==="plan"?"规划结果":"问答回执")+"。请保留本页；结果未知时先核对原命令回执，不要重复提交。");
  const source=deviceId;
  try{const r=await api("/act",{id,action});if(source!==deviceId)return;outcome(r,id);
  if(action.op==="chat"&&presentAnswer(r,answer)){
    el("chatInput").value="";setNotice("本次独立问答已完成，回答仅供参考。");
  }
  if(action.op==="ask"&&r.state==="accepted")el("question").value="";
  if(action.op==="register"&&r.state==="accepted"&&!r.remaining?.length)clearDraft();
  if((action.op==="create"||action.op==="register")&&r.state==="accepted"){
    for(const field of ["name","description","criteria","budget"])el(field).value="";
    el("new").querySelector("details").open=!!r.remaining?.length;
  }}
  catch(e){if(e.status===401)pairing();else if(e.status&&e.status<500){discard(id);setNotice(e.message)}
    else outcome({state:"unknown"},id)}
  finally{busy=false;await sync();lock()}
}
let chatVersion="",chatExpires=0,chatExtensionExpires=0,chatLinked=false,chatTimer,chatWindowRequest=0;
function resetChatWindow(){
  ++chatWindowRequest;clearTimeout(chatTimer);chatTimer=undefined;
  chatVersion="";chatExpires=chatExtensionExpires=0;chatLinked=false;el("chatMode").value="once";
  text("chatReply","");text("chatNotice","");
}
function rememberChatWindow(window){
  clearTimeout(chatTimer);chatVersion=window.version;chatExpires=window.expires||0;
  if("turns" in window)chatLinked=!!window.linked;
  chatExtensionExpires=window.extensionExpires||chatExpires;el("chatMode").value="resume";
  if(chatExpires){
    const version=chatVersion;
    chatTimer=setTimeout(()=>{if(chatVersion!==version)return;resetChatWindow();text("chatNotice","临时问答已到期，请重新新建。未调用模型。");},Math.max(0,chatExpires-Date.now()));
  }
}
function clearChat(){
  resetChatWindow();el("chatCode").value="";el("chatInput").value="";
}
async function chatWindow(action){
  const source=deviceId,ticket=el("chatDot").value;
  if(!source||!ticket||busy||!online)return;
  const request=++chatWindowRequest,current=()=>request===chatWindowRequest&&source===deviceId&&ticket===el("chatDot").value;
  const body={ticket,action};
  if(["history","extend","share","link","clear"].includes(action)){
    const latest=await api("/dialogue",{ticket,action:"read"});if(!current())return;
    if(!latest.window){resetChatWindow();return text("chatNotice","当前没有有效临时问答。");}
    rememberChatWindow(latest.window);
    if(action==="history")body.version=chatVersion;
  }
  if(action==="share"||action==="link"||action==="clear"||action==="extend"){
    const detail=action==="link"?"签发双向接续码？另一有同一 Dot 独立问答权限的本人端需先预览确认。确认后两端共享最新三轮，每次提问仍需确认费用，同时只允许一次生成；任一端删除、撤权或到期即撤回双方，不能转授，重启失效。码三分钟内一次有效。":
      action==="share"?"向具有同一 Dot 问答权限的本人端一次性复制此刻最近三轮。后续不共享。交接码三分钟内有效，只能使用一次。请勿转发给他人。":action==="clear"?(chatLinked?"删除并撤回双向接续双方的临时问答？":"删除这份问答并使由它接收的副本失效？"):
      "将最近三轮问答从 "+new Date(chatExpires).toLocaleTimeString()+" 保留至 "+new Date(chatExtensionExpires).toLocaleTimeString()+"？不调用模型。"+(chatLinked?"将共同延长双方窗口，受双方授权和一小时时限约束，旧版本失效。":"旧交接码失效，其他端副本不会自动延长。");
    if(action==="extend"&&chatExtensionExpires<=chatExpires)return text("chatNotice","已到来源、设备或一小时时限，不能延长。副本需原端先主动延长；过期问答无法恢复。");
    if(!confirm(detail)||!current())return;
    Object.assign(body,{version:chatVersion,confirmed:true});
  }
  if(action==="take"){
    const code=el("chatCode").value.trim();if(!code)return setNotice("请填写一次性交接码。");
    const preview=await api("/dialogue",{ticket,action:"inspect",code});
    if(!current()||code!==el("chatCode").value.trim())return;
    const offer=preview.offer;if(!offer)return setNotice("交接码不可用，请回原端重新核对。");
    const mode=offer.mode==="link"?"双向接续后两端共享最新三轮，每次提问仍需确认费用，同时只允许一次生成。任一端删除、撤权或到期即撤回双方，不能转授，主控重启失效。":"仅接收此刻副本，不含来源之后的问答。来源删除、撤权或到期后副本失效，不能转授。";
    if(!confirm(el("chatDot").selectedOptions[0].textContent+" · 接收当前 "+offer.turns+" 轮，保留至 "+new Date(offer.expires).toLocaleTimeString()+"？"+mode+"不执行任务，不调用模型。")||!current())return;
    Object.assign(body,{code,version:offer.version,confirmed:true});
  }
  const r=await api("/dialogue",body);
  if(!current())return;
  if(action==="take")el("chatCode").value="";
  if(!r.window){resetChatWindow();return text("chatNotice","当前没有有效临时问答。");}
  rememberChatWindow(r.window);
  if(r.history)text("chatReply",r.history.map((pair,i)=>"第 "+(i+1)+" 轮 · 问："+pair.question+"\\n答："+pair.answer).join("\\n\\n"));
  else if(r.window.latest)text("chatReply",r.window.latest.question+"\\n"+r.window.latest.answer);
  text("chatNotice",r.code?(action==="link"?"双向接续码　":"一次性复制码　")+r.code:r.window.busy?"正在处理。请稍后重新查询。":(r.window.linked?"双向接续 · ":"")+"已保留 "+r.window.turns+" 轮，至 "+new Date(r.window.expires).toLocaleTimeString());
}
for(const [name,op] of [["chatRead","read"],["chatHistory","history"],["chatExtend","extend"],["chatForget","clear"],["chatShare","share"],["chatLink","link"],["chatTake","take"]])
  el(name).onclick=guard(()=>chatWindow(op));
el("chatClear").onclick=clearChat;el("chatDot").onchange=clearChat;
el("chatSend").onclick=guard(async()=>{
  const ticket=el("chatDot").value,prompt=el("chatInput").value.trim(),detailed=el("chatStyle").value==="detail";
  const mode=el("chatMode").value;
  if(!ticket||!prompt)return setNotice("请选择 Dot 并输入问题。");
  if(mode==="resume"){
    await chatWindow("read");
    if(ticket!==el("chatDot").value||prompt!==el("chatInput").value.trim()||el("chatMode").value!=="resume")return;
  }
  const context=mode==="new"?"new":mode==="resume"?chatVersion:undefined;
  if(mode==="resume"&&!context)return setNotice("请先重查上次临时回答。");
  const info=!context?"仅本次问题。":context==="new"?"新建临时问答，默认保留 15 分钟。":chatLinked?"连同两端最新三轮发送，回答会出现在另一端。":"连同最近三轮临时问答发送。";
  if(confirm(el("chatDot").selectedOptions[0].textContent+" · "+info+"发给 API 模型，可能计费。不读取任务，不执行操作。主控在内存中暂存本次回答最多 15 分钟，仅供这台设备断线后取回。")){
    ++chatWindowRequest;text("chatReply","");await send({op:"chat",ticket,prompt,detailed,confirmed:true,context,recover:true,understand:true});
  }
});
el("plan").onclick=guard(async()=>{
  const target=el("target").value,prompt=el("prompt").value.trim();
  if(!target||!prompt)return setNotice("请选择目标并填写需求。");
  if(confirm("仅将需求与目标类型发给总 Dot 的 API 模型，可能另行计费。不会自动登记或执行。"))await send({op:"plan",target,prompt});
});
function forgetAnswerReference(){
  ++answerEpoch;
  const ref=reference("consoleAnswer");sessionStorage.removeItem("consoleAnswer");clearTimeout(answerTimer);
  if(ref&&ref.device===deviceId&&online)void api("/receipt",{id:ref.id,forget:true}).catch(()=>{});
}
el("chatClear").onclick=()=>{forgetAnswerReference();clearChat()};
el("chatDot").onchange=()=>{forgetAnswerReference();clearChat()};
el("check").onclick=guard(async()=>{const id=ids()[0],source=deviceId;if(!source||!id||busy)return;
  const answer=answerContext(id);
  const r=await api("/receipt",{id,...(answer?{recover:true}:{})});if(deviceId!==source)return;outcome(r,id);
  presentAnswer(r,answer);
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
setInterval(()=>{if(online&&topic&&!busy&&!reading&&!document.hidden)void readThread()},3000);
setInterval(()=>{if(deviceId&&!busy&&!scan&&!document.hidden)sync()},15000);sync();
`;
