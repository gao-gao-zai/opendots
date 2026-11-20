// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 通知（m5-spec 第 8 节、11.2）：开启按钮和这个浏览器的权限状态（8.1）、如实标注（8.5）、
// 分类开关和"前台时不弹"、"只显示种类"（8.2、8.3，存在服务端的 settings.notify，所有浏览器和托盘的气泡共用，m6-spec 5.8）。
// 权限只能在点击里要（Firefox 72+、Safari 要求）；不是安全上下文时浏览器不给弹，提示改用 127.0.0.1 或 localhost 打开。
import { useEffect, useState } from "react";
import { Button } from "../../components/Button.tsx";
import { FieldRow, FormRows, SwitchRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import type { DotKind } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { notifyText } from "../../i18n/zh.ts";
import { notificationPermission } from "../../lib/browserNotifier.ts";
import { NOTIFY_CATEGORIES } from "../../lib/notifier.ts";
import type { NotifyCategory, PermissionState } from "../../lib/notifier.ts";
import { SaveBar, useSettingsSection } from "./SettingFields.tsx";

export const NOTIFY_KEYS = ["notify"] as const;

/** 权限一行怎么写：状态点的颜色、状态、说明，能不能点"开启系统通知"。 */
export interface PermissionView {
  kind: DotKind;
  state: string;
  hint: string;
  canRequest: boolean;
}

/** 浏览器的端口（地址里没写时按协议的默认端口）。 */
export function pagePort(loc: Pick<Location, "port" | "protocol">): string {
  return loc.port || (loc.protocol === "https:" ? "443" : "80");
}

export function permissionView(permission: PermissionState, secure: boolean, port: string): PermissionView {
  if (!secure) return { kind: "err", state: notifyText.permission.insecure, hint: notifyText.insecure(port), canRequest: false };
  switch (permission) {
    case "granted":
      return { kind: "run", state: notifyText.permission.granted, hint: notifyText.grantedHint, canRequest: false };
    case "denied":
      return { kind: "err", state: notifyText.permission.denied, hint: notifyText.deniedHint, canRequest: false };
    case "default":
      return { kind: "wait", state: notifyText.permission.default, hint: notifyText.defaultHint, canRequest: true };
    case "unsupported":
      return { kind: "idle", state: notifyText.permission.unsupported, hint: notifyText.unsupportedHint, canRequest: false };
  }
}

/** 这个浏览器的通知权限：点按钮后、切回窗口时（可能在浏览器设置里改过）重新读。 */
function usePermission(): [PermissionState, () => void] {
  const [p, setP] = useState<PermissionState>(() => (typeof window === "undefined" ? "unsupported" : notificationPermission()));
  useEffect(() => {
    const read = () => setP(notificationPermission());
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, []);
  const request = () => {
    if (typeof Notification === "undefined") return;
    // 必须在点击里调（Firefox 72+、Safari）
    void Notification.requestPermission().then(setP, () => setP(notificationPermission()));
  };
  return [p, request];
}

function PermissionRow() {
  const [permission, request] = usePermission();
  const secure = typeof window === "undefined" ? true : window.isSecureContext;
  const port = typeof window === "undefined" ? "7787" : pagePort(window.location);
  const v = permissionView(permission, secure, port);
  const test = () => {
    try {
      new Notification(notifyText.testTitle, { body: notifyText.testBody, tag: "opendots-test" });
    } catch {
      // 弹不出来（安卓 Chrome 只许经 Service Worker）：不管
    }
  };
  return (
    <FieldRow label={notifyText.permissionLabel} hint={v.hint}>
      <div className="notify-perm">
        <StatusDot kind={v.kind} label={v.state} />
        {v.canRequest && (
          <Button variant="primary" viewOnly onClick={request}>
            {notifyText.enable}
          </Button>
        )}
        {permission === "granted" && secure && <Button viewOnly onClick={test}>{notifyText.test}</Button>}
      </div>
    </FieldRow>
  );
}

export function NotifySettings() {
  const section = useSettingsSection(NOTIFY_KEYS);
  const { settings, form, setForm } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  const n = form.notify;
  const set = (k: keyof typeof n, v: boolean) => setForm({ ...form, notify: { ...n, [k]: v } });
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (section.dirty) section.save.mutate(section.patch);
      }}
    >
      <Section title={notifyText.browserTitle} desc={notifyText.browserHint}>
        <FormRows>
          <PermissionRow />
        </FormRows>
      </Section>
      <div className="notice info set-lead">{notifyText.honest}</div>
      <Section title={notifyText.categoriesTitle} desc={notifyText.categoriesHint}>
        <FormRows>
          {NOTIFY_CATEGORIES.map((c: NotifyCategory) => {
            const [title, hint] = notifyText.categories[c];
            return <SwitchRow key={c} label={title} hint={hint} checked={n[c]} onChange={(v) => set(c, v)} />;
          })}
        </FormRows>
      </Section>
      <Section title={notifyText.howTitle}>
        <FormRows>
          <SwitchRow label={notifyText.suppressWhenFocused[0]} hint={notifyText.suppressWhenFocused[1]} checked={n.suppressWhenFocused} onChange={(v) => set("suppressWhenFocused", v)} />
          <SwitchRow label={notifyText.kindOnly[0]} hint={notifyText.kindOnly[1]} checked={n.kindOnly} onChange={(v) => set("kindOnly", v)} />
        </FormRows>
      </Section>
      <p className="set-note">{notifyText.titleNote}</p>
      <SaveBar section={section} problems={[]} />
    </form>
  );
}
