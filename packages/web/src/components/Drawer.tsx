// SPDX-License-Identifier: GPL-3.0-or-later
// 右侧抽屉（base.css 的 .drawer）：Dot 详情、任务单、Agent 都在同一个抽屉里打开，宽 400px。
// 宽屏（≥ 1200px）把主栏推开，窄屏浮在上面带一层淡阴影。抽屉里可以一层层点进去（useDrawerStack），再返回。
// 按"关闭抽屉"的快捷键关上（D-278，默认 Esc，在设置的"快捷键"里改）：菜单开着时先关菜单，确认框开着时不关抽屉，
// 规则见 lib/keybindings.ts 的 globalActionFor。
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { kbText, t } from "../i18n/zh.ts";
import { currentPlatform, formatBinding, globalActionForEvent, useKeybindings } from "../lib/keybindings.ts";
import { IconButton } from "./Button.tsx";

interface DrawerCtx {
  onClose: () => void;
  onBack?: () => void;
}

const DrawerContext = createContext<DrawerCtx | null>(null);

const CLOSE_MS = 220;

/**
 * 抽屉的外壳。放在 ConversationLayout、ListLayout 的 drawer 参数里（布局把它放在主栏右边）。
 * open 由页面管（可以跟着路由，也可以用 useDrawerStack）；children 一般是一个 DrawerPanel。
 * 关上时内容再留一会儿，收起的动画里不会突然变空。
 */
export function Drawer({
  open,
  onClose,
  onBack,
  label = "详情",
  children,
}: {
  open: boolean;
  onClose: () => void;
  /** 有上一层时给：面板标题左边出现返回键。 */
  onBack?: () => void;
  label?: string;
  children?: ReactNode;
}) {
  const [closing, setClosing] = useState(false);
  const last = useRef<ReactNode>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open) last.current = children;

  useEffect(() => {
    if (open) {
      setClosing(false);
      return;
    }
    if (!wasOpen.current) return;
    setClosing(true);
    const h = window.setTimeout(() => {
      last.current = null;
      setClosing(false);
    }, CLOSE_MS);
    return () => window.clearTimeout(h);
  }, [open]);

  // 打开时把焦点放进抽屉，关上时还给原来的地方。
  // 关上时抽屉先变成 inert（这次提交里就设上了），里面有焦点的元素被浏览器移走，焦点落到 body 上；
  // 所以到这里时焦点在 body（或者还在抽屉里）就还回去。焦点已经在别处（比如点了主栏里的东西）就不动。
  useEffect(() => {
    if (open && !wasOpen.current) {
      returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      panelRef.current?.querySelector<HTMLElement>("[data-drawer-focus]")?.focus({ preventScroll: true });
    } else if (!open && wasOpen.current) {
      const back = returnTo.current;
      const now = document.activeElement;
      const lost = !now || now === document.body || !!panelRef.current?.contains(now);
      if (back && back.isConnected && lost) back.focus({ preventScroll: true });
      returnTo.current = null;
    }
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (globalActionForEvent(e) !== "drawer.close") return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const ctx = useMemo<DrawerCtx>(() => ({ onClose, onBack }), [onClose, onBack]);
  const content = open ? children : closing ? last.current : null;

  return (
    <aside className={`drawer${open ? " is-open" : ""}`} aria-label={label} aria-hidden={!open} inert={!open}>
      <div className="drawer-inner" ref={panelRef}>
        <DrawerContext.Provider value={ctx}>{content}</DrawerContext.Provider>
      </div>
    </aside>
  );
}

/**
 * 抽屉里的一层：顶上是（返回）、小标题（任务单 / Agent / Dot）、标题、tools（一般是一个 Menu）、关闭；
 * 中间是可滚动的 body；footer 是底部一行（比如“在任务单页打开”）。
 */
export function DrawerPanel({
  kicker,
  title,
  tools,
  footer,
  children,
}: {
  kicker?: ReactNode;
  title?: ReactNode;
  tools?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const ctx = useContext(DrawerContext);
  const closeKey = useKeybindings().bindings["drawer.close"][0];
  const closeLabel = closeKey ? kbText.closeWith(formatBinding(closeKey, currentPlatform())) : t.common.close;
  return (
    <div className="drawer-panel">
      <header className="drawer-head">
        {ctx?.onBack && <IconButton viewOnly icon="chevLeft" label="返回" className="back" onClick={ctx.onBack} />}
        {kicker && <span className="kicker">{kicker}</span>}
        {title && <span className="title">{title}</span>}
        <span className="drawer-tools">
          {tools}
          {ctx && <IconButton viewOnly icon="x" label={closeLabel} className="close" onClick={ctx.onClose} data-drawer-focus="" />}
        </span>
      </header>
      <div className="drawer-body">{children}</div>
      {footer && <div className="drawer-foot">{footer}</div>}
    </div>
  );
}

/** 抽屉里的一块：13px 弱化色的小标题（可带数量、右边一个“全部”“管理”链接），块与块之间 28px。 */
export function DrawerSection({ title, count, more, children }: { title?: ReactNode; count?: number | null; more?: ReactNode; children?: ReactNode }) {
  return (
    <section className="drawer-sec">
      {(title || more) && (
        <h3 className="sec-title">
          {title}
          {count !== undefined && count !== null && <span className="n">{count}</span>}
          {more && <span className="more">{more}</span>}
        </h3>
      )}
      {children}
    </section>
  );
}

export interface DrawerStack<T> {
  stack: readonly T[];
  /** 现在显示的那一层。 */
  top: T | null;
  isOpen: boolean;
  canBack: boolean;
  /** 从抽屉外面打开：清掉之前的层。 */
  open: (panel: T) => void;
  /** 再点一次同一个“详情”就关上，否则打开它。 */
  toggle: (panel: T) => void;
  /** 从抽屉里面点进去一层（和当前一样就不动）。 */
  push: (panel: T) => void;
  back: () => void;
  close: () => void;
}

/**
 * 抽屉里一层层点进去的历史（不跟路由走的抽屉用）。keyOf 判断两层是不是同一个，默认按 JSON 比。
 * 用法：const d = useDrawerStack<Panel>(); <Drawer open={d.isOpen} onClose={d.close} onBack={d.canBack ? d.back : undefined}>…</Drawer>
 */
export function useDrawerStack<T>(keyOf: (panel: T) => string = (p) => JSON.stringify(p)): DrawerStack<T> {
  const [stack, setStack] = useState<T[]>([]);
  const keyRef = useRef(keyOf);
  keyRef.current = keyOf;
  return useMemo(() => {
    const same = (a: T | undefined, b: T) => a !== undefined && keyRef.current(a) === keyRef.current(b);
    return {
      stack,
      top: stack.at(-1) ?? null,
      isOpen: stack.length > 0,
      canBack: stack.length > 1,
      open: (p: T) => setStack([p]),
      toggle: (p: T) => setStack((s) => (s.length > 0 && same(s.at(-1), p) ? [] : [p])),
      push: (p: T) => setStack((s) => (same(s.at(-1), p) ? s : [...s, p])),
      back: () => setStack((s) => s.slice(0, -1)),
      close: () => setStack([]),
    };
  }, [stack]);
}
