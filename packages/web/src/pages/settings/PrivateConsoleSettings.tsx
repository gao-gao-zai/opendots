// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState } from "react";
import { type ConsoleAdmin, type ConsoleInfo, type ConsolePermission } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { CheckField, TextField } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";

const names: Record<ConsolePermission, string> = {
  create: "登记任务", control: "暂停、恢复和取消", revise: "修订已暂停的任务",
  request: "申请断网只读派发（每次都需本人独立验证）",
  write: "允许另行申请项目工作区写入，需同时勾选派发申请",
  directory: "显示获准项目工作区的完整目录（路径可能包含用户名，不会发往私聊）",
  steps: "查看普通执行步骤并按已选权限处理（修订保留步骤，派发需选定具体步骤）",
  review: "提交人工验收结论，核对步骤还需步骤权限。每次需本人独立验证",
  dotControl: "允许暂停和申请恢复所选负责人的整个 Dot，影响所有入口和不可见任务。恢复需独立验证，可能产生费用",
  verify: "允许登记通行密钥，在专用域名核验本设备或本人私聊中同范围的派发、原派发审批、验收和 Dot 恢复",
  accept: "确认本版负责人接单（不会启动执行器）",
  talk: "独立问答（允许所选专业 Dot，若同时允许规划则含总 Dot。每次确认，可能计费）",
  ask: "查看和参与任务问答（与本次入口内获准同一目标问答的设备共享）",
  inbox: "回答待办并处理本机项目断网派发。超过 1 美元或写入须独立验证，写入还须另授派发与写入权限",
  plan: "向总 Dot 请求规划提案（不会自动建单）",
};
type Submit = { send: (input: ConsoleAdmin) => Promise<void>; busy: boolean };
const time = (n: number) => new Date(n).toLocaleString();
function Connect({ send, busy }: Submit) {
  const [label, name] = useState("我的主控");
  const [address, addressTo] = useState("");
  const [host, hostTo] = useState("");
  const [port, portTo] = useState("9443");
  const [cert, certificate] = useState<File>();
  const [key, privateKey] = useState<File>();
  const [ack, consent] = useState(false);
  const [error, set] = useState("");
  async function start() {
    if (!cert || !key || !ack) return;
    if (cert.size > 65536 || key.size > 16384) return set("证书或私钥文件过大");
    try {
      const [chain, pem] = await Promise.all([cert.text(), key.text()]);
      await send({ action: "start", label, address, host: host || address, port: Number(port), cert: chain, key: pem, acknowledge: true });
    } catch { set("无法读取证书文件，请重新选择。"); }
  }
  return <Section title="开启独立 HTTPS 入口" desc="仅限已有的可信局域网或 VPN。请先为专用域名或内网 IP 准备手机信任的证书，勿将端口映射至公网。">
    <div className="set-stack">
      <TextField label="主控名称" value={label} onChange={name} />
      <TextField label="本机私网 IPv4 地址" hint="支持局域网和 100.64.0.0/10 VPN 地址。" value={address} onChange={addressTo} />
      <TextField label="证书对应的专用主机名" hint="只填域名，不含协议或端口。使用 IP 证书时留空。" value={host} onChange={hostTo} />
      <TextField label="专用端口" value={port} onChange={portTo} />
      <label className="field">PEM 证书链<input type="file" accept=".crt,.pem" onChange={e => certificate(e.target.files?.[0])} /></label>
      <label className="field">对应的无口令 PEM 私钥<input type="file" accept=".key,.pem" onChange={e => privateKey(e.target.files?.[0])} /></label>
      <CheckField label="我确认入口仅在可信私网可达，允许已配对设备查看授权范围内的任务与验收摘要。"
        hint="证书和私钥在本机加载，重启后需要重新开启并配对。手机保存会话 Cookie 和未确认操作的编号。若另行登记通行密钥，凭据由系统管理。主控保留设备操作记录。"
        checked={ack} onChange={consent} />
      {error && <p role="alert">{error}</p>}
      <div><Button variant="primary" disabled={busy || !ack || !address || !label || !key || !cert} onClick={start}>开启本次入口</Button></div>
    </div>
  </Section>;
}
function Confirm({ item, options, busy, send }: Submit & { item: ConsoleInfo["candidates"][number]; options: ConsoleInfo["targets"] }) {
  const [targets, change] = useState<string[]>([]);
  const [permissions, permit] = useState<ConsolePermission[]>([]);
  const [hours, duration] = useState("8");
  const [budget, cap] = useState("1");
  const [checked, match] = useState(false);
  return <Section title={"核对设备 · " + item.label} desc={"请在手机上核对 " + item.check + "，有效至 " + time(item.expires)}>
    <div className="set-stack">
      <strong>允许查看的目标</strong>
      <p className="muted">所选资源下现有和后续的受管任务均可见。更换机器身份或授权变化后需重新配对。</p>
      {!options.length && <p>请先在本机配置专业 Dot 及可操作资源。</p>}
      {options.map(t => <CheckField key={t.id} label={t.label} checked={targets.includes(t.id)}
        onChange={on => change(on ? [...targets, t.id] : targets.filter(k => k !== t.id))} />)}
      <strong>可选操作（默认只读）</strong>
      {(Object.keys(names) as ConsolePermission[]).map(v => <CheckField key={v} label={names[v]} checked={permissions.includes(v)}
        onChange={on => permit(on ? [...permissions, v] : permissions.filter(p => p !== v))} />)}
      {(permissions.includes("ask") || permissions.includes("plan")) &&
        <p className="muted">问答会将问题、本版私网问答与任务和验收状态发给专业 Dot 的 API 模型。提案只传需求和目标类型给当前总 Dot。模型调用可能另行计费，受 Dot 用量限制，不计入执行预算。均无工具和设置权限。</p>}
      <TextField label="授权有效期（1 至 168 小时）" value={hours} onChange={duration} />
      <TextField label="每项任务预算上限（美元）" value={budget} onChange={cap} />
      <CheckField label="设备名称、核对标识、授权范围均正确" checked={checked} onChange={match} />
      <div><Button variant="primary" disabled={busy || !targets.length || !checked}
        onClick={() => send({ action: "approve", id: item.id, check: item.check, targets, permissions, hours: Number(hours), maxUsd: Number(budget) })}>允许本次配对</Button>
        <Button disabled={busy} onClick={() => send({ action: "revoke", id: item.id })}>拒绝</Button></div>
    </div>
  </Section>;
}
function Verify({ item, busy, send }: Submit & { item: ConsoleInfo["approvals"][number] }) {
  const [passphrase, set] = useState("");
  return <Section title="本人核验 · 设备申请" desc={"有效至 " + time(item.expires)}>
    <p>{item.summary}</p>
    <TextField label="本机密钥库口令" type="password" value={passphrase} onChange={set} />
    <Button disabled={busy || !passphrase} onClick={() => {
      void send({ action: "verify", id: item.id, passphrase }); set("");
    }}>核验并执行本次操作</Button>
  </Section>;
}
function Trust({ device, busy, send }: Submit & { device: ConsoleInfo["devices"][number] }) {
  const [passphrase, set] = useState("");
  const key = device.passkey;
  if (!key) return null;
  if (key.trusted) return <p>已信任通行密钥 · <code>{key.fingerprint}</code></p>;
  return <div className="set-stack">
    <p>逐位比对设备页面的公钥指纹 <code>{key.fingerprint}</code>。仅在本人设备上刚完成登记且指纹一致时确认。同步的通行密钥也可能在其他设备可用。</p>
    <TextField label="本机密钥库口令" type="password" value={passphrase} onChange={set} />
    <Button disabled={busy || !passphrase} onClick={() => {
      void send({ action: "trust", id: device.id, fingerprint: key.fingerprint, passphrase }); set("");
    }}>指纹一致，允许核验本次配对范围内的操作</Button>
  </div>;
}
export function PrivateConsoleSettings() {
  const { api } = useServices();
  const [view, update] = useState<ConsoleInfo>();
  const [busy, lock] = useState(false);
  const [error, report] = useState("");
  const [invitation, invite] = useState("");
  const path = "/private-console";
  useEffect(() => {
    let live = true;
    api.get<ConsoleInfo>(path).then(v => { if (live) update(v); }, () => { if (live) report("无法读取入口，请检查本机配对状态。"); });
    return () => { live = false; };
  }, [api]);
  useEffect(() => {
    if (!invitation) return;
    const timer = setTimeout(() => invite(""), 180000);
    return () => clearTimeout(timer);
  }, [invitation]);
  async function send(input?: ConsoleAdmin) {
    report(""); lock(true);
    try {
      const v = input ? await api.post<ConsoleInfo>(path, input) : await api.get<ConsoleInfo>(path);
      update(v);
      if (input || v.candidates.length || !v.origin) invite(v.invitation ?? "");
    } catch (e) {
      report(e instanceof Error ? e.message : "未能确认操作，请刷新。");
    } finally { lock(false); }
  }
  return <>
    <Section title="私网浏览器" actions={<Button viewOnly disabled={busy} onClick={() => send()}>刷新状态</Button>}>
      {error && <p role="alert">{error}</p>}
      {view && (view.origin ? <>
        <p>已开启 · <code>{view.origin}</code></p>
        <p className="muted">手机打开此地址并提交邀请，然后在这里刷新状态完成核对。关闭会撤销设备和待验证操作，已受理的工作仍可能继续。</p>
        <Button disabled={busy} onClick={() => send({ action: "invite" })}>生成配对邀请</Button>
        <Button disabled={busy} onClick={() => send({ action: "stop" })}>立即关闭并撤销所有设备</Button>
        {invitation && <p>一次性邀请 · 三分钟内有效 <code>{invitation}</code></p>}
      </> : <p>已关闭 · 当前仅本机管理入口可用。</p>)}
    </Section>
    {view && !view.origin && <Connect busy={busy} send={send} />}
    {view?.candidates.map(c => <Confirm key={c.id} item={c} options={view.targets} busy={busy} send={send} />)}
    {view?.approvals.map(a => <Verify key={a.id} item={a} busy={busy} send={send} />)}
    {view?.devices.map(d => <Section key={d.id} title={d.label} desc={"最近活动 " + time(d.last) + " · 有效至 " + time(d.expires)}>
      <p>设备编号 <code>{d.id}</code> · {d.permissions.map(k => names[k]).join("、") || "只读"}</p>
      {d.targets.map(t => <p key={t}>{view.targets.find(v => v.id === t)?.label ?? "授权范围已变更"}</p>)}
      <Trust key={d.passkey?.fingerprint} device={d} send={send} busy={busy} />
      <Button disabled={busy} onClick={() => send({ action: "revoke", id: d.id })}>撤销此设备</Button>
    </Section>)}
    {view && view.recent.length > 0 && <Section title="最近操作">{view.recent.map((a, i) =>
      <details key={i}><summary>{time(a.at)} · {a.label} · {a.operation} · {a.outcome}</summary>
        <p>设备 {a.device}　目标 {a.target}　执行机 {a.machine}　版本 {a.revision ?? "—"}</p><code>{a.command}</code></details>)}</Section>}
  </>;
}
