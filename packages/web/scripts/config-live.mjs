// SPDX-License-Identifier: GPL-3.0-or-later
// Offline integration evidence: real Web components -> real HTTP handlers ->
// real ConfigChanges/ManagedRuntime/CommandBus/SQLite/VaultManager. The model,
// initial entities and the patrol's running-agent input are explicit fixtures.
// Run ONLY in a disposable Linux source slot, from packages/web. See README.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import dns from "node:dns";
import dgram from "node:dgram";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { json } from "node:stream/consumers";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "linux", "Use an isolated Linux build slot");
assert.equal(process.env.OPENDOTS_CONFIG_LIVE_OFFLINE, "1", "Explicit offline fixture opt-in required");
const reportPath = process.env.CONFIG_LIVE_REPORT && resolve(process.env.CONFIG_LIVE_REPORT);
const chromeBin = process.env.CHROME_BIN || "/usr/bin/google-chrome";
assert.ok(isAbsolute(chromeBin), "CHROME_BIN must be an absolute local executable path");
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
assert.equal(JSON.parse(await readFile(join(webRoot, "package.json"), "utf8")).name, "@opendots/web");
assert.equal(resolve(process.cwd()), webRoot, "Start from packages/web");
const tempBase = resolve(tmpdir());
const root = await mkdtemp(join(tempBase, "opendots-config-live-"));
// Also clean an early import/setup failure, before backend cleanup is installed.
process.once("exit", () => {
  if (relative(tempBase, root).startsWith("opendots-config-live-")) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
});
await mkdir(join(root, "home")); await mkdir(join(root, "tmp"));
const cleanEnv = { PATH: process.env.PATH || "/usr/bin:/bin", HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"), LANG: "C.UTF-8", NO_COLOR: "1", GIT_CONFIG_NOSYSTEM: "1" };
// Do this before importing any project module or Vite. Do not inherit provider
// keys, proxies, CLI homes, .env files, SSH agents, or the user's application data.
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, cleanEnv);

const allowedHost = host => ["127.0.0.1", "::1", "localhost", "[::1]"].includes(String(host).toLowerCase());
const deniedConnections = [];
function allow(host) {
  if (!allowedHost(host)) { deniedConnections.push("non-loopback"); throw new Error("Offline fixture blocked a non-loopback connection"); }
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let first = args[0]; if (Array.isArray(first)) first = first[0];
  if (first && typeof first === "object") { assert.ok(!first.path, "Unix sockets are outside this fixture"); allow(first.host || first.hostname || "localhost"); }
  else { assert.equal(typeof first, "number", "Only TCP loopback connections are allowed"); allow(typeof args[1] === "string" ? args[1] : "localhost"); }
  return connect.apply(this, args);
};
const lookup = dns.lookup.bind(dns), promiseLookup = dns.promises.lookup.bind(dns.promises);
dns.lookup = (host, ...args) => { allow(host); return lookup(host, ...args); };
dns.promises.lookup = (host, ...args) => { allow(host); return promiseLookup(host, ...args); };
for (const name of ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
  dns[name] = () => { throw new Error("DNS resolution is disabled in the offline fixture"); };
  if (name in dns.promises) dns.promises[name] = dns[name];
}
dgram.createSocket = () => { throw new Error("UDP is disabled in the offline fixture"); };
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => { const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url); allow(url.hostname); return realFetch(input, init); };
syncBuiltinESMExports();

// Dynamic imports preserve the environment/network guards above.
const { build } = await import("vite");
const { default: react } = await import("@vitejs/plugin-react");
const { CommandBody, requestedConfigChange } = await import("../../contracts/src/index.ts");
const { decide, patrolDueAt } = await import("../../core/src/index.ts");
const { CommandBus } = await import("../../server/src/bus/command-bus.ts");
const { openDatabase } = await import("../../server/src/db/database.ts");
const { SqliteStore } = await import("../../server/src/store/sqlite-store.ts");
const { SqliteWebSessionStore } = await import("../../server/src/store/web-sessions.ts");
const { Projector } = await import("../../server/src/store/projector.ts");
const { fx } = await import("../../server/src/store/fixtures.ts");
const { ConfigChanges } = await import("../../server/src/config-changes/service.ts");
const { ManagedRuntime } = await import("../../server/src/managed-context/runtime.ts");
const { ManagedContexts } = await import("../../server/src/managed-context/store.ts");
const { createFaux, fauxAssistantMessage, fauxToolCall } = await import("../../server/src/dot/testing/faux.ts");
const { makeHarness } = await import("../../server/src/http/test-helpers.ts");
const { VaultManager } = await import("../../server/src/secrets/manager.ts");
const { TEST_KDF, TEST_KDF_LIMITS } = await import("../../server/src/secrets/testing.ts");
const entryFile = join(webRoot, "scripts", ".config-live-window-" + randomUUID() + ".jsx");
const proof = "offline fixture owner proof only";
const dbFile = join(root, "fixture.db");
const db = openDatabase(dbFile), store = new SqliteStore(db), projector = new Projector(db);
const sessions = new SqliteWebSessionStore(db);
const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
const ids = { newId: kind => kind + "_" + randomUUID() };
const runtimeErrors = [], inputs = [], requests = [];
const bus = new CommandBus({ db, store, clock, decide, ids, logger: { error() { runtimeErrors.push("command-bus-error"); } } });
const vault = new VaultManager({ db, sink: bus, feed: bus, keyFile: join(root, "keys", "master.key"),
  kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS } });
let runtime, server, chrome, timer;
const result = Promise.withResolvers();
const prefix = "/" + randomUUID() + "/";
const browserSource = String.raw`
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createApiClient } from "../src/api/client.ts";
import { ServicesContext } from "../src/api/services.ts";
import { LiveEvents } from "../src/api/eventStream.ts";
import { useWorkOrder } from "../src/api/queries.ts";
import { ImportAgentDraft } from "../src/pages/settings/AgentDrafts.tsx";
import { BotSettings } from "../src/pages/settings/BotSettings.tsx";
import { ManagedConversation } from "../src/pages/work-orders/ManagedConversation.tsx";
import "../src/styles/tokens.css";
import "../src/styles/base.css";
import "../src/styles/conversation.css";
import "../src/styles/settings-forms.css";
import "../src/styles/agents-workorders.css";

const orderId="wo_1",proof="offline fixture owner proof only";
async function fixture(action,body={}){const res=await fetch("fixture/"+action,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});const data=await res.json();if(!res.ok)throw Error(data.error||"fixture failed");return data}
function mount(){
  const queryClient=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:60000,refetchOnWindowFocus:false}}});
  const writes=[];window.exercise={writes,sent:0};
  const api=createApiClient({base:location.pathname+"api",fetch:async(url,init)=>{
    const bot=/\/private-bots\/(qq|telegram)$/.exec(url);
    if(bot){
      if(init?.method && init.method!=="GET"){window.exercise.unexpectedBotWrite=true;throw Error("No bot writes permitted")}
      return Response.json({platform:bot[1],botId:"123",enabled:false,configured:true,connected:false,status:"离线表单 "+bot[1],
        account:null,candidate:null,configVersion:"11111111-1111-4111-8111-111111111111",allow:["dot_1"],defaultDot:"dot_1",
        features:{markdown:false,buttons:false,stream:false,template:""},dots:[{id:"dot_1",name:"演示助手"}]});
    }
    const reading=(init?.method??"GET")==="GET"&&new URL(url,location.href).pathname.endsWith("/config-changes");
    const read=reading ? (window.exercise.configRead={done:false}) : null;
    const response=await fetch(url,init);
    if(read)read.done=response.ok;
    if(init?.method==="POST"){const body=JSON.parse(init.body);writes.push({route:new URL(url,location.href).pathname,status:response.status,action:body.action,ownerProof:!!body.passphrase,digestBound:!!body.digest})}
    return response;
  }});
  const live=new LiveEvents({url:"unused-offline-events",createSource:()=>{throw Error("SSE is not part of this fixture")},scheduler:window,onEvent:()=>{},onOutput:()=>{}});
  function Page(){
    const order=useWorkOrder(orderId).data;
    const dot=useQuery({queryKey:["fixture-dot"],queryFn:()=>api.get("/dots/dot_1")}).data;
    return <main style={{maxWidth:760,margin:"auto",padding:16}}><h1>离线真实配置链路</h1>
      <ImportAgentDraft/>
      <aside id="actual-conversation">{dot&&order?.managed&&<ManagedConversation dot={dot} workOrderId={orderId} m={order.managed} ready={true} initialText="" onSent={()=>window.exercise.sent++}/>}</aside>
      <aside id="bot-form"><BotSettings/></aside>
    </main>;
  }
  createRoot(document.getElementById("root")).render(<QueryClientProvider client={queryClient}><ServicesContext.Provider value={{api,queryClient,live}}><Page/></ServicesContext.Provider></QueryClientProvider>);
}
async function until(label,check){const end=performance.now()+12000;while(!check()){if(performance.now()>end)throw Error("Timed out: "+label);await new Promise(r=>setTimeout(r,25))}}
function buttons(doc,label,scope=doc){return [...scope.querySelectorAll("button")].filter(el=>el.textContent.trim()===label&&el.getClientRects().length)}
function button(doc,label,scope=doc){const found=buttons(doc,label,scope);if(found.length!==1)throw Error("Expected one button "+label+", got "+found.length);return found[0]}
function type(field,value){const w=field.ownerDocument.defaultView,proto=field.tagName==="TEXTAREA"?w.HTMLTextAreaElement.prototype:w.HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,"value").set.call(field,value);field.dispatchEvent(new w.InputEvent("input",{bubbles:true,inputType:"insertText",data:value}))}
function card(doc,id){return [...doc.querySelectorAll("section")].find(s=>[...s.querySelectorAll("p")].some(p=>p.textContent.startsWith("操作编号 "+id)))}
async function run(){
  const pass=[],snapshots=[];const check=(ok,label)=>{if(!ok)throw Error(label);pass.push(label)};
  const frame=document.createElement("iframe");frame.width=760;frame.height=1050;frame.src="?frame=1";document.body.append(frame);
  const doc=()=>frame.contentDocument,state=()=>doc().defaultView.exercise;
  const snapshot=(label,scope)=>snapshots.push({label,text:scope.innerText.slice(0,3500)});
  await until("managed conversation",()=>doc().querySelector("#actual-conversation [data-composer]"));
  const draft=doc().querySelector("#actual-conversation [data-composer]");
  type(draft,"把全局并发改为 4");
  await until("preflight",()=>!doc().querySelector("#actual-conversation button.send").disabled);
  doc().querySelector("#actual-conversation button.send").click();
  await until("explicit grant requested in conversation",()=>doc().querySelector("#actual-conversation select")?.value==="maxConcurrentAgents");
  check(state().writes.length===0&&state().sent===0&&draft.value==="把全局并发改为 4","proposal-opens-inline-with-draft-without-grant-or-send");
  await until("actual config and managed conversation",()=>buttons(doc(),"限时允许查询和提议")[0]?.disabled===false&&doc().querySelector("#actual-conversation [data-composer]"));
  const refresh=async predicate=>{
    const ready=()=>!button(doc(),"刷新提议和回执").disabled;
    await until("config refresh enabled",ready);
    // Auto-refresh may already show this card. Wait for this click's GET before trying another action.
    const previous=state().configRead;
    button(doc(),"刷新提议和回执").click();
    const current=state().configRead;
    if(!current||current===previous)throw Error("Config refresh did not start");
    await until("config refresh",()=>current.done&&ready()&&predicate());
  };
  const grant=async field=>{const select=doc().querySelector("#actual-conversation select");select.value=field;select.dispatchEvent(new (doc().defaultView.Event)("change",{bubbles:true}));await until("selected field",()=>doc().body.innerText.includes("把 "+field+" 设为"));await until("grant enabled",()=>!button(doc(),"限时允许查询和提议").disabled);const count=state().writes.length;button(doc(),"限时允许查询和提议").click();await until("grant receipt",()=>state().writes.length>count&&!button(doc(),"限时允许查询和提议").disabled)};
  const send=async text=>{const input=doc().querySelector("#actual-conversation [data-composer]"),before=state().sent;type(input,text);await until("composer enabled",()=>!doc().querySelector("#actual-conversation button.send").disabled);doc().querySelector("#actual-conversation button.send").click();await until("managed message receipt",()=>state().sent===before+1&&input.value==="")};
  await grant("patrolIntervalMin");
  let backend=await fixture("state");check(backend.grants.some(g=>g.field==="patrolIntervalMin"&&g.workOrderId===orderId&&g.revision===1),"real-grant-bound-to-owner-task-revision-field");
  await send("只查巡检间隔");backend=await fixture("state");check(backend.operations.length===0&&backend.patrol===null,"read-only-message-no-proposal-or-write");
  const ownerInput=doc().querySelector("#actual-conversation [data-composer]");
  const suggest=()=>[...doc().querySelectorAll("#actual-conversation button")].find(b=>b.textContent.startsWith("仅替换草稿"));
  const messages=state().sent;
  type(ownerInput,"把离线配置负责人的巡检改成半小时，其他助手不变");
  await until("owner-bound suggestion",()=>suggest()?.textContent.includes("30 分钟"));
  type(ownerInput,"把其他助手的巡检改为半小时");
  await until("different owner cannot reuse suggestion",()=>!suggest());
  type(ownerInput,"把本单巡检改成半小时");
  await until("explicit scope suggestion",()=>suggest()?.textContent.includes("30 分钟"));
  suggest().click();
  await until("minutes draft",()=>ownerInput.value==="把本单巡检间隔改为 30 分钟"&&!suggest());
  backend=await fixture("state");
  check(state().sent===messages&&backend.operations.length===0&&backend.patrol===null,"cadence-replacement-is-a-draft-only");
  doc().querySelector("#actual-conversation button.send").click();
  await until("explicit send of normalized draft",()=>state().sent===messages+1&&ownerInput.value==="");
  backend=await fixture("state");const original=backend.operations[0].id;
  await until("proposal appeared automatically in this conversation",()=>!!card(doc(),original));
  check(doc().querySelector("#actual-conversation").contains(card(doc(),original)),"inline-approval-after-send-without-page-switch");
  check(backend.patrol===null&&backend.operations[0].status==="pending","fake-model-real-tool-proposes-without-writing");
  check(card(doc(),original).innerText.includes("沿用全局值（15 分钟） → 30 分钟"),"real-exact-before-after-preview");snapshot("pending-real-difference",card(doc(),original));
  button(doc(),"批准并应用本次差异",card(doc(),original)).click();await until("real saved receipt",()=>card(doc(),original)?.innerText.includes("已保存，等待调度检查"));
  backend=await fixture("state");check(backend.patrol===30&&backend.operations.find(o=>o.id===original).verified,"owner-confirmation-commits-real-dot-update");
  check(state().writes.at(-1).digestBound&&!state().writes.at(-1).ownerProof,"approval-bound-to-exact-digest");
  await fixture("observe-patrol");await refresh(()=>card(doc(),original)?.innerText.includes("调度检查已读到新值"));check(true,"real-patrol-comparison-observes-effective-setting");
  button(doc(),"预览恢复差异",card(doc(),original)).click();await until("real restore proposal",()=>doc().body.innerText.includes("恢复自 "+original));backend=await fixture("state");const restored=backend.operations[0].id;
  check(backend.patrol===30&&backend.operations[0].status==="pending"&&backend.operations[0].after===null,"restore-preview-does-not-write");
  check(card(doc(),restored).innerText.includes("30 分钟 → 沿用全局值（15 分钟）"),"restore-has-its-own-exact-difference");
  button(doc(),"批准并应用本次差异",card(doc(),restored)).click();await until("restore saved",()=>card(doc(),restored)?.innerText.includes("已保存"));backend=await fixture("state");check(backend.patrol===null,"separate-owner-confirmation-restores-inheritance");
  await grant("maxConcurrentAgents");await send("把 maxConcurrentAgents 设为 1");backend=await fixture("state");const high=backend.operations[0].id;
  await refresh(()=>!!card(doc(),high));check(button(doc(),"批准并应用本次差异",card(doc(),high)).disabled,"global-setting-requires-independent-owner-proof");
  type(card(doc(),high).querySelector('input[type="password"]'),"invalid offline proof");await until("wrong proof enabled",()=>!button(doc(),"批准并应用本次差异",card(doc(),high)).disabled);
  button(doc(),"批准并应用本次差异",card(doc(),high)).click();await until("wrong proof rejected",()=>state().writes.at(-1)?.status===403);backend=await fixture("state");check(backend.concurrent===6,"real-vault-rejects-wrong-owner-proof-without-write");
  await refresh(()=>!!card(doc(),high));type(card(doc(),high).querySelector('input[type="password"]'),proof);await until("correct proof enabled",()=>!button(doc(),"批准并应用本次差异",card(doc(),high)).disabled);
  button(doc(),"批准并应用本次差异",card(doc(),high)).click();await until("global setting saved",()=>card(doc(),high)?.innerText.includes("已保存"));backend=await fixture("state");check(backend.concurrent===1&&backend.operations.find(o=>o.id===high).verified,"real-vault-owner-confirmation-commits-global-setting");
  check(!card(doc(),high).querySelector('input[type="password"]'),"owner-proof-input-cleared");snapshot("real-global-setting-saved",card(doc(),high));
  await send("把 patrolIntervalMin 设为 60");backend=await fixture("state");const revoked=backend.operations[0].id;await refresh(()=>!!card(doc(),revoked));
  const section=[...doc().querySelectorAll("section")].find(s=>s.querySelector("h2,h3")?.textContent==="负责本单的 Dot 巡检间隔"&&buttons(doc(),"撤销授权",s).length);
  const beforeRevoke=state().writes.length;
  button(doc(),"撤销授权",section).click();
  await until("revoke response",()=>state().writes.slice(beforeRevoke).some(w=>w.action==="revoke"&&w.status===200));
  await until("revoked pending operation",()=>card(doc(),revoked)?.innerText.includes("配置已变化"));backend=await fixture("state");check(backend.patrol===null&&!backend.grants.some(g=>g.field==="patrolIntervalMin"),"revocation-invalidates-real-pending-proposal");
  const replay=await fixture("replay",{id:revoked});check(replay.status===409,"revoked-difference-cannot-be-replayed");
  await grant("patrolIntervalMin");await send("把 patrolIntervalMin 设为 45");backend=await fixture("state");const stale=backend.operations[0].id;await refresh(()=>!!card(doc(),stale));
  await fixture("pause-version");button(doc(),"批准并应用本次差异",card(doc(),stale)).click();await until("old-page conflict",()=>state().writes.at(-1)?.status===409);
  backend=await fixture("state");check(backend.patrol===null&&backend.revision===2&&backend.paused,"task-version-conflict-refuses-old-browser-approval");
  await refresh(()=>card(doc(),stale)?.innerText.includes("配置已变化"));snapshot("real-version-conflict",card(doc(),stale));
  button(doc(),"接收或粘贴方案").click();
  const imported = () => [...doc().querySelectorAll("section")].find(s=>s.querySelector("h2,h3")?.textContent==="外部 Agent 方案");
  await until("agent import editor",()=>imported()?.querySelector("textarea"));
  type(imported().querySelector("textarea"),JSON.stringify({field:"notify.budget",value:false}));
  await until("import preview enabled",()=>!button(doc(),"核对方案差异").disabled);
  button(doc(),"核对方案差异").click();
  await until("import draft",()=>imported().querySelector('input[type="password"]'));
  backend=await fixture("state");
  check(backend.notifyBudget===true&&imported().innerText.includes("新值 关闭")&&button(doc(),"本人批准并应用这一项").disabled,"import-shows-boolean-difference-before-owner-approval");
  type(imported().querySelector('input[type="password"]'),proof);
  await until("import owner approval enabled",()=>!button(doc(),"本人批准并应用这一项").disabled);
  button(doc(),"本人批准并应用这一项").click();
  await until("import saved",()=>imported().innerText.includes("已保存。操作编号"));
  backend=await fixture("state");
  check(backend.notifyBudget===false&&!imported().querySelector('input[type="password"]'),"import-saves-one-field-with-vault-proof-cleared");
  const form=doc().querySelector("#bot-form");
  await until("bot platform selector",()=>form.querySelector("select"));
  const platform=form.querySelector("select");
  platform.value="qq";platform.dispatchEvent(new frame.contentWindow.Event("change",{bubbles:true}));
  await until("QQ offline form",()=>form.innerText.includes("离线表单 qq")&&form.querySelector("textarea"));
  const raw=form.querySelector("textarea"),key=form.querySelector('input[type="password"]'),consent=[...form.querySelectorAll('input[type="checkbox"]')].at(-1);
  const preview=async draft=>{
    type(raw,JSON.stringify(draft));
    await until("bot draft active",()=>!button(doc(),"预览方案并清空凭据与同意",form).disabled);
    button(doc(),"预览方案并清空凭据与同意",form).click();
  };
  type(key,"offline-form-only");consent.click();
  await preview({platform:"qq",botId:"456",credential:"not-allowed"});
  await until("invalid bot draft discarded",()=>form.querySelector('[role="alert"]')&&!raw.value);
  check(!key.value&&!consent.checked&&!form.innerText.includes("not-allowed"),"bot-invalid-fields-clear-proof-and-consent");
  await preview({platform:"qq",botId:"456",allow:["missing"]});
  await until("unknown Dot can be corrected",()=>form.innerText.includes("不存在或已归档"));
  check(raw.value.includes("missing"),"bot-safe-draft-retained-for-correction");
  await preview({platform:"qq",botId:"456",features:{markdown:true,stream:true}});
  await until("bot difference",()=>buttons(doc(),"确认差异，将方案填入表单",form).length);
  check(form.innerText.includes("123 → 456"),"bot-shows-old-and-new-id-before-filling");
  button(doc(),"确认差异，将方案填入表单",form).click();
  await until("bot form filled",()=>form.innerText.includes("方案已填入"));
  consent.click();await until("disclosure selected",()=>consent.checked);
  check(button(doc(),"保存并连接",form).disabled&&!state().unexpectedBotWrite,"bot-new-id-must-not-reuse-credential-or-connect");
  return {pass,snapshots};
}
let reported=false;function report(result){if(reported)return;reported=true;return fetch("result",{method:"POST",body:JSON.stringify(result)})}
if(window===window.parent){window.addEventListener("error",event=>report({error:event.message}));window.addEventListener("unhandledrejection",event=>report({error:String(event.reason)}));run().then(report,error=>report({error:error.stack}))}else mount();
`;

try {
  assert.equal(store.find("dots", {}).length, 0, "Temporary database must start empty");
  const record = await bus.submit({ commandId: randomUUID(), actor: "runtime", issuedAt: clock.now(),
    body: { type: "vault.record", payload: { keyId: vault.keyId(), mode: "default", reason: "record" } } });
  assert.equal(record.status, "accepted");
  await vault.enablePassphrase(proof); assert.equal(vault.mode(), "passphrase");
  const dot = fx.dot({ name: "离线配置负责人", projectIds: [], patrolIntervalMin: null });
  projector.upsert("dots", dot); projector.upsert("dotSessions", fx.dotSession());
  projector.upsert("workOrders", fx.workOrder({ status: "working", managed: { goalId: "goal_fixture", goalTitle: "离线配置验收",
    revision: 1, scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] } }));
  const service = new ConfigChanges({ db, store, bus, clock, sessions, vault, open: () => true });
  assert.equal(service.view().compatible, true, "Actual source manual/config contract must match");
  const contexts = new ManagedContexts(db, store, text => text);
  const { faux, streamSimple } = createFaux();
  runtime = new ManagedRuntime({ configChanges: service, contexts, clock, sink: bus, feed: bus, store,
    resolveModel: async () => ({ model: faux.getModel() }),
    streamSimple: (model, context, options) => { inputs.push(JSON.stringify(context)); return streamSimple(model, context, options); },
    enabled: () => true, onError: () => runtimeErrors.push("managed-runtime-error") });
  runtime.start();
  const h = await makeHarness({ store, sink: bus, feed: bus, sessions, vault, clock, ids,
    configChanges: service, managedContexts: contexts, gate: () => "open" });
  assert.ok(h.cookie.startsWith("od_session="), "Real pairing route must issue the owner session");
  assert.equal((await h.request("GET", "/api/v1/config-changes", { cookie: null })).status, 401);
  await writeFile(entryFile, browserSource);
  const bundle = await build({ configFile: false, envDir: false, publicDir: false, plugins: [react()],
    define: { "process.env.NODE_ENV": '"production"' },
    build: { write: false, lib: { entry: entryFile, formats: ["es"] } } });
  const files = [bundle].flat().flatMap(part => part.output), entry = files.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry, "Vite entry missing");
  const css = files.filter(file => file.fileName.endsWith(".css")).map(file => file.source).join("\n");
  function reply(res, value, status = 200) { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(value)); }
  const state = () => ({ ...service.view(), notifyBudget: store.settings().notify.budget, patrol: store.get("dots", dot.id).patrolIntervalMin,
    concurrent: store.settings().maxConcurrentAgents, revision: store.get("workOrders", "wo_1").managed.revision,
    paused: store.get("workOrders", "wo_1").managed.paused });
  async function handle(req, res) {
    assert.ok(allowedHost(req.socket.remoteAddress?.replace(/^::ffff:/, "")), "HTTP peer must be loopback");
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'");
    if (url.pathname === "/favicon.ico" && req.method === "GET") return res.writeHead(204).end();
    assert.ok(url.pathname.startsWith(prefix), "Unknown fixture URL prefix: " + url.pathname);
    const path = url.pathname.slice(prefix.length);
    if (path === "" && req.method === "GET") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><div id="root"></div><script type="module" src="${entry.fileName}"></script>`);
    const chunk = files.find(file => file.type === "chunk" && file.fileName === path);
    if (chunk && req.method === "GET") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(chunk.code);
    if (path === "result" && req.method === "POST") { const verdict = await json(req); res.writeHead(204).end(); return result.resolve(verdict); }
    if (path.startsWith("fixture/")) {
      assert.equal(req.method, "POST"); const body = await json(req);
      if (path === "fixture/state") return reply(res, state());
      if (path === "fixture/observe-patrol") {
        projector.upsert("agents", fx.agent({ id: "fixture-patrol-probe", dotId: dot.id, status: "running", runningSince: clock.now() }));
        const current = store.get("dots", dot.id), minutes = current.patrolIntervalMin ?? store.settings().patrol.intervalMin;
        const observed = patrolDueAt(store, current, clock.nowMs() + minutes * 60_000 + 1000, store.settings().patrol.intervalMin,
          ms => service.observePatrol(dot.id, ms / 60_000, current.patrolIntervalMin == null));
        assert.ok(typeof observed !== "string", "Real patrol eligibility/comparison must reach the configured interval");
        return reply(res, { observed: true });
      }
      if (path === "fixture/replay") {
        assert.deepEqual(Object.keys(body), ["id"]); const op = service.operation(body.id);
        const replay = await h.request("POST", "/api/v1/config-changes", { body: { action: "approve", id: op.id, digest: op.digest } });
        return reply(res, { status: replay.status });
      }
      if (path === "fixture/pause-version") {
        assert.deepEqual(body, {}); const w = store.get("workOrders", "wo_1");
        const changed = await bus.submit({ actor: "user", commandId: randomUUID(), issuedAt: clock.now(),
          body: CommandBody.parse({ type: "work_order.control", payload: { workOrderId: w.id, revision: w.managed.revision, action: "pause" } }) });
        assert.equal(changed.status, "accepted"); return reply(res, { paused: true });
      }
      assert.fail("Unknown fixture operation");
    }
    assert.ok(path.startsWith("api/"), "Unknown route");
    const route = "/" + path.slice(4), reads = ["/dots", "/dots/dot_1", "/work-orders", "/work-orders/wo_1", "/dots/dot_1/managed-context", "/config-changes"];
    let response;
    if (req.method === "GET") {
      assert.ok(reads.includes(route) || /^\/config-changes\/[a-f0-9-]{36}$/.test(route), "Unexpected GET route");
      response = await h.request("GET", "/api/v1" + route + url.search);
    } else {
      assert.equal(req.method, "POST"); assert.ok(["/dots/dot_1/messages", "/config-changes", "/config-changes/import"].includes(route), "Unexpected write route");
      assert.equal(url.search, ""); const body = await json(req);
      if (route.endsWith("/messages")) {
        const change = requestedConfigChange(body.text);
        faux.setResponses([fauxAssistantMessage([fauxToolCall(change ? "config_propose" : "config_read", change || { field: "patrolIntervalMin" })], { stopReason: "toolUse" })]);
      }
      response = await h.request("POST", "/api/v1" + route, { body });
      if (route.endsWith("/messages")) await runtime.drain();
    }
    requests.push({ method: req.method, route, status: response.status });
    res.writeHead(response.status, { "Content-Type": "application/json; charset=utf-8" }).end(await response.text());
  }
  server = createServer((req, res) => { handle(req, res).catch(error => { res.destroy(); result.reject(error); }); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  chrome = spawn(chromeBin, ["--headless", "--disable-gpu", "--window-size=1000,1100", "--no-first-run", "--disable-background-networking",
    "--disable-sync", "--disable-extensions", "--disable-component-update", "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--user-data-dir=" + join(root, "chrome"),
    `http://127.0.0.1:${server.address().port}${prefix}`], { env: cleanEnv, stdio: "ignore" });
  chrome.once("error", result.reject); chrome.once("exit", code => result.reject(new Error("Chrome exited early: " + code)));
  timer = setTimeout(() => result.reject(new Error("config-live timed out")), 120_000);
  const verdict = await result.promise;
  if (verdict.error) console.error(JSON.stringify(requests.slice(-12)));
  assert.equal(verdict.error, undefined, verdict.error); assert.ok(verdict.pass?.length >= 15, "Incomplete browser evidence");
  assert.deepEqual(runtimeErrors, []); assert.deepEqual(deniedConnections, []);
  const final = state(); assert.equal(final.patrol, null); assert.equal(final.concurrent, 1); assert.equal(final.revision, 2); assert.equal(final.paused, true);
  assert.ok(requests.some(r => r.route.endsWith("/messages") && r.status === 200));
  assert.ok(requests.some(r => r.route === "/config-changes" && r.status === 403));
  assert.ok(requests.some(r => r.route === "/config-changes" && r.status === 409));
  const durable = JSON.stringify([db.all("SELECT * FROM config_changes"), db.all("SELECT * FROM command_receipts"), db.all("SELECT * FROM events")]);
  assert.ok(!durable.includes(proof) && !inputs.join("\n").includes(proof), "Owner proof must not enter durable logs or model context");
  const evidence = { kind: "offline-real-config-integration", pass: verdict.pass, snapshots: verdict.snapshots, requests,
    fakeModelRequests: inputs.length, realModelRequests: 0, backend: ["real SQLite", "real paired Web session", "real HTTP route authorization", "real VaultManager owner proof with test KDF parameters", "real CommandBus", "real ConfigChanges", "real ManagedRuntime", "real patrolDueAt interval comparison"],
    boundaries: ["Bot form uses an offline view fixture, no bot write allowed", "Initial valid entities, fake model replies and running-agent patrol input are fixtures", "Paired cookie is held by the local HTTP bridge; browser cookie storage is not tested", "No executor, real patrol timer, production data, actual model, deployment or real platform is used", "Network guard is script-level plus Chrome DNS/CSP restrictions, not a kernel network namespace"],
    final: { patrol: final.patrol, concurrent: final.concurrent, revision: final.revision, paused: final.paused },
    operations: final.operations.map(({ id, field, status, after, verified, runtime, restoreOf }) => ({ id, field, status, after, verified, runtime, restoreOf })) };
  if (reportPath) await writeFile(reportPath, JSON.stringify(evidence, null, 2) + "\n");
  console.log("PASS config-live " + JSON.stringify(evidence));
} finally {
  clearTimeout(timer); server?.close(); server?.closeAllConnections();
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, "exit"); chrome.kill(); const force = setTimeout(() => chrome.kill("SIGKILL"), 5000); await exited; clearTimeout(force);
  }
  await runtime?.stop(); await vault.settle(); vault.close(); db.close();
  assert.ok(entryFile.startsWith(join(webRoot, "scripts") + sep) && entryFile.endsWith(".jsx")); await rm(entryFile, { force: true });
  assert.ok(relative(tempBase, resolve(root)).startsWith("opendots-config-live-"), "Cleanup must target the generated temporary directory");
  // Chrome's profile workers may finish their last write just after the
  // browser process exits. Keep cleanup bounded and fail on persistent errors.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
