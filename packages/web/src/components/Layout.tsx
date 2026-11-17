// SPDX-License-Identifier: GPL-3.0-or-later
// 页面布局和常用块（base.css 的“页面布局”“卡片、区块、键值、列表行”）。
// 两种页：对话类（Dot、总管、Agent）用 ConversationLayout，760 宽，顶栏 + 滚动区 + 底部输入区；
// 列表和管理类（任务单、收件箱、记忆、信息搜集、设置、层级图）用 ListLayout，960 宽，22px 页标题。
// 两种都可以带一个右侧抽屉（drawer 参数放 <Drawer>）。
import type { HTMLAttributes, ReactNode, Ref } from "react";
import { Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";

function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

/** 非对话页的页标题：22px 粗体，下面空 24px；actions 靠右（主按钮放这里）。children 跟在标题后面（比如一个 StatusDot）。 */
export function PageHeader({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-head">
      <h1>{title}</h1>
      {children}
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  );
}

/** 对话页的顶栏标题：可选的面包屑（“Agent /”）、名字、状态。 */
export function TopbarTitle({ crumb, children, status }: { crumb?: { href: string; label: ReactNode }; children: ReactNode; status?: ReactNode }) {
  return (
    <>
      {crumb && (
        <>
          <a className="crumb" href={crumb.href}>
            {crumb.label}
          </a>
          <span className="sep">/</span>
        </>
      )}
      <span className="t">{children}</span>
      {status}
    </>
  );
}

/**
 * 底部输入区的外壳：和对话栏一样宽、留出同样的滚动条位置，左右边缘对齐。
 * Composer 自己带着它；别的放在底部的东西（只读提示这类）也包一层这个。
 */
export function BottomBar({ children }: { children: ReactNode }) {
  return (
    <div className="composer-wrap">
      <div className="composer-in">{children}</div>
    </div>
  );
}

/**
 * 对话类页面：顶栏（title 左、actions 右）、滚动区（上下 24px 淡出、稳定的滚动条位置）、底部输入区。
 * variant：thread 是对话（块与块之间 24px，15px 正文）；page 是普通 760 栏（Agent 详情）。
 * scrollRef 挂到滚动区上（比如 lib/useStickToBottom.ts 的贴底）。
 */
export function ConversationLayout({
  title,
  actions,
  banner,
  composer,
  drawer,
  variant = "thread",
  scrollRef,
  topbarRule,
  children,
}: {
  title: ReactNode;
  actions?: ReactNode;
  /** 顶栏下面、不跟着滚动的一条（暂停、出错这类横幅），和对话栏对齐。 */
  banner?: ReactNode;
  /** 底部：一般是 <Composer>（它自己带 BottomBar）。 */
  composer?: ReactNode;
  drawer?: ReactNode;
  variant?: "thread" | "page";
  scrollRef?: Ref<HTMLDivElement>;
  /** 顶栏下面画一条线（内容一直滚到顶栏下面时用）。 */
  topbarRule?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="layout">
      <div className="layout-main">
        <header className={cx("topbar", topbarRule && "has-rule")}>
          <div className="topbar-title">{title}</div>
          {actions && <div className="topbar-actions">{actions}</div>}
        </header>
        {banner && <div className="layout-banner">{banner}</div>}
        <div className="scroll fade" ref={scrollRef}>
          <div className={variant === "thread" ? "thread" : "conv-col"}>{children}</div>
        </div>
        {composer}
      </div>
      {drawer}
    </div>
  );
}

/**
 * 列表和管理类页面：960 栏，页标题（title、actions），内容。
 * footer 是贴在底部的保存条（“有 1 项改动还没保存”+ 还原、保存），给了就自动在内容下面留出位置。
 * 不给 title 时自己在 children 里放 PageHeader（比如标题旁边要放东西）。
 */
export function ListLayout({
  title,
  actions,
  footer,
  drawer,
  scrollRef,
  children,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  drawer?: ReactNode;
  scrollRef?: Ref<HTMLDivElement>;
  children?: ReactNode;
}) {
  const hasFooter = footer !== undefined && footer !== null && footer !== false;
  return (
    <div className="layout">
      <div className="layout-main">
        <div className="scroll" ref={scrollRef}>
          <div className={cx("page-col", hasFooter && "has-savebar")}>
            {title !== undefined && <PageHeader title={title} actions={actions} />}
            {children}
          </div>
        </div>
        {hasFooter && (
          <div className="savebar">
            <div className="savebar-in">{footer}</div>
          </div>
        )}
      </div>
      {drawer}
    </div>
  );
}

/** 页面里的一块：15px 粗体标题（可带数量、说明、右边的按钮），块与块之间 40px。 */
export function Section({
  title,
  count,
  desc,
  actions,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  count?: number | null;
  desc?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section className={cx("section", className)} id={id}>
      {(title || actions) && (
        <div className="section-head">
          {title && <h2>{title}</h2>}
          {count !== undefined && count !== null && <span className="n">{count.toLocaleString("zh-CN")}</span>}
          {actions && <div className="section-actions">{actions}</div>}
        </div>
      )}
      {desc && <p className="section-desc">{desc}</p>}
      {children}
    </section>
  );
}

/** 卡片：1px 边、12px 圆角、浮起色底。pad 加 16px 内边距。 */
export function Card({ pad, className, children, ...rest }: { pad?: boolean } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cx("card", pad && "card-pad", className)} {...rest}>
      {children}
    </div>
  );
}

/** 一组可点的行（抽屉里的任务单、Agent，列表里的条目）。 */
export function Rows({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="rows" role={label ? "list" : undefined} aria-label={label}>
      {children}
    </div>
  );
}

/**
 * 一行：前面一个图标或头像，中间标题（可带 #编号）和一行弱化的小字，后面时间、状态、箭头。
 * 给 href 是链接，给 onClick 是按钮，都不给就是普通一行。
 */
export function Row({
  href,
  onClick,
  icon,
  lead,
  num,
  title,
  sub,
  time,
  status,
  trailing,
  chevron,
  selected,
  compact,
  titleAttr,
}: {
  href?: string;
  onClick?: () => void;
  icon?: IconName;
  /** 代替图标放在最前面的东西（比如 Avatar）。 */
  lead?: ReactNode;
  /** 编号（#12），弱化色。 */
  num?: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  time?: ReactNode;
  /** 一般是一个 StatusDot。 */
  status?: ReactNode;
  trailing?: ReactNode;
  chevron?: boolean;
  selected?: boolean;
  compact?: boolean;
  /** 悬停提示。 */
  titleAttr?: string;
}) {
  const cls = cx("row", compact && "row-compact", selected && "is-selected");
  const inner = (
    <>
      {lead ?? (icon && <Icon name={icon} />)}
      <span className="row-main">
        <span className="row-title">
          {num !== undefined && num !== null && <span className="num">{num}</span>}
          {title}
        </span>
        {sub && <span className="row-sub">{sub}</span>}
      </span>
      {time && <span className="row-time">{time}</span>}
      {status}
      {trailing}
      {chevron && <Icon name="chevRight" size="sm" className="chev" />}
    </>
  );
  if (href) {
    return (
      <a className={cls} href={href} title={titleAttr} aria-current={selected ? "true" : undefined}>
        {inner}
      </a>
    );
  }
  if (onClick) {
    return (
      <button type="button" className={cls} onClick={onClick} title={titleAttr} aria-pressed={selected}>
        {inner}
      </button>
    );
  }
  return (
    <div className={cls} title={titleAttr}>
      {inner}
    </div>
  );
}

/** 键值表（抽屉里的“办理 / 来源 / 截止”这类）：标签不换行，值占满剩下的宽度。null、undefined、false 的那一项不画。 */
export function KeyValue({ items }: { items: readonly (readonly [ReactNode, ReactNode] | null | false | undefined)[] }) {
  return (
    <dl className="kv">
      {items.map((it, i) =>
        it ? (
          <div key={i} style={{ display: "contents" }}>
            <dt>{it[0]}</dt>
            <dd>{it[1]}</dd>
          </div>
        ) : null,
      )}
    </dl>
  );
}

/** 整块的空状态：一个图标、一句标题、一行说明、一个按钮。列表里的一行“暂无”用 ui.tsx 的 Empty。 */
export function EmptyState({ icon, title, children, action }: { icon?: IconName; title?: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-state">
      {icon && <Icon name={icon} />}
      {title && <h2>{title}</h2>}
      {children && <p>{children}</p>}
      {action && <div className="actions-row">{action}</div>}
    </div>
  );
}
