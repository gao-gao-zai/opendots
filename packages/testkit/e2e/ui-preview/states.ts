// SPDX-License-Identifier: GPL-3.0-or-later
// 界面预览里"有名字的画面"：名字 → 路由（hash）、截图前要点的元素、悬停的位置、一句说明。
// 截图脚本（shoot.ts）按名字截；serve.ts 把整张表写进 state.json，给手动打开、别的脚本用。
// 改界面时如果路由或"打开抽屉"的方式变了，改这里就行（seed.ts 里的数据不用动）。
import type { PreviewIds } from "./seed.ts";

/** 设置页的分区，和网页的 SETTINGS_SECTIONS（packages/web/src/lib/router.ts）一致。 */
export const SETTINGS_SECTIONS = ["general", "shortcuts", "providers", "projects", "workspaces", "codex", "dots", "patrol", "info", "memory", "purge"] as const;

export interface PreviewState {
  /** 网页的 hash 路由（# 开头）。 */
  route: string;
  /** 这个画面里是什么（中文，给人看）。 */
  note: string;
  /** 打开页面、等稳定以后先点的元素（CSS 选择器）；找不到时照样截图并给出警告。 */
  click?: string;
  /** 截图前鼠标停在的位置（CSS 像素）。 */
  hover?: [number, number];
  /** 截图前在页面里执行的一段 JS（比如展开所有折叠块）。 */
  script?: string;
}

const enc = encodeURIComponent;

/** 专业 Dot 对话页顶栏的"详情"按钮（打开 Dot 的详情抽屉）。 */
const DOT_DETAILS = 'button[title="用量、会话、任务单、Agent"]';
/** 抽屉里的合并记录滚到中间。 */
const SHOW_MERGE_SKIP = 'document.querySelector(".cv-merge-act")?.scrollIntoView({ block: "center" });';
/**
 * 新建 Agent 的表单：智能体换成 deepseek-harness、档位点每步审批（受控的下拉框要用原生的 setter 再发 change），
 * 等重画完把档位一列下面那一行约束强度滚到中间。
 */
const PICK_DSH_ASK = `(() => {
  const sel = [...document.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === "rt:acp:deepseek-harness"));
  if (sel) {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, "rt:acp:deepseek-harness");
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }
  setTimeout(() => {
    document.querySelectorAll('input[name="preset"]')[1]?.click();
    setTimeout(() => document.querySelector(".ag-level-note")?.scrollIntoView({ block: "center" }), 50);
  }, 50);
})();`;

/**
 * 设置 · 快捷键：先把改过的键交给页面（写 localStorage 的 opendots-keybindings、发一次 storage 事件让页面重读，再马上删掉，
 * 免得同一个 Chrome 里后面截的画面也用这些键），等重画完点某一行的"添加"、在录键框里按一个键。
 */
const giveKeybindings = (overrides: Record<string, string[]>) => `
  const K = "opendots-keybindings";
  localStorage.setItem(K, ${JSON.stringify(JSON.stringify(overrides))});
  window.dispatchEvent(new StorageEvent("storage", { key: K }));
  localStorage.removeItem(K);`;
const shortcutsScript = (overrides: Record<string, string[]>, row: string, key: { key: string; code: string; altKey?: boolean }) => `(() => {${giveKeybindings(overrides)}
  setTimeout(() => {
    document.querySelector('[data-kb-action="${row}"] .kb-add')?.click();
    setTimeout(() => {
      document.querySelector('[data-kb-action="${row}"] .kb-capture')
        ?.dispatchEvent(new KeyboardEvent("keydown", { ...${JSON.stringify(key)}, bubbles: true, cancelable: true }));
    }, 80);
  }, 80);
})();`;

/** 设置 · 快捷键：交给页面改过的键，等重画完点某一行的"恢复默认"。 */
const shortcutsResetScript = (overrides: Record<string, string[]>, row: string) => `(() => {${giveKeybindings(overrides)}
  setTimeout(() => {
    [...document.querySelectorAll('[data-kb-action="${row}"] .kb-reset button')].find((b) => b.textContent === "恢复默认")?.click();
  }, 80);
})();`;

/** Dot 详情抽屉里点开标题是 title 的那个 Agent（抽屉里点进去一层）。 */
const openDrawerAgent = (title: string) =>
  `[...document.querySelectorAll("a.row")].find((a) => a.textContent?.includes(${JSON.stringify(title)}))?.click();`;

/** 按灌好的数据生成整张表。 */
export function buildStates(ids: PreviewIds): Record<string, PreviewState> {
  const d = ids.dots;
  const wo = ids.workOrders;
  const ag = ids.agents;
  const states: Record<string, PreviewState> = {
    dot: {
      route: `#/dots/${enc(d.fe)}`,
      note: "前后端管家的对话：你的消息、Dot 的回复、折起来的状态更新、Agent「摸清会话过期逻辑」交回的汇报、Agent「实现记住我」等你批准的命令（pnpm db:migrate）",
    },
    "dot-drawer": {
      route: `#/dots/${enc(d.fe)}`,
      note: "同一页，点对话里的任务单 #12「登录页加记住我」：有抽屉的界面在抽屉里打开（现在的界面会跳到任务单页）",
      click: `main a[href="#/work-orders/${enc(wo.remember)}"]`,
    },
    "dot-docs": { route: `#/dots/${enc(d.docs)}`, note: "文档管家的对话：招行文档、发布说明草稿（有一处转给总管、一处直接问你）" },
    "dot-tester": { route: `#/dots/${enc(d.tester)}`, note: "测试守门员的对话：冒烟测试的任务单、一直在跑的信息搜集" },
    chief: {
      route: `#/dots/${enc(d.chief)}`,
      note: "总管的对话：把这周的事拆成三张任务单（#13 #14 #15）、转来文档管家的问题（三个快捷回答）、ECB 信息搜集等你批准",
    },
    agent: {
      route: `#/agents/${enc(ag.remember)}`,
      note: "Agent「实现记住我」（#12 第 3 步）：在跑，等你批准 pnpm db:migrate；时间线有指令、思考、跑完的命令和输出、改动的文件",
    },
    "agent-done": { route: `#/agents/${enc(ag.probe)}`, note: "Agent「摸清会话过期逻辑」（#12 第 1 步，只读）：已完成，有汇报" },
    "agent-running": { route: `#/agents/${enc(ag.currency)}`, note: "Agent「多币种：汇率表和金额换算」（#13）：有一条一直在跑的命令" },
    "agent-failed": { route: `#/agents/${enc(ag.deps)}`, note: "Agent「升级依赖并修复弃用警告」（#11）：进程中途退出，失败" },
    "agent-spawn": { route: `#/agents/${enc(ag.ecb)}`, note: "Agent「试接 ECB 每日汇率接口」（#13，联网）：还没派出去，等你批准" },
    agents: { route: "#/agents", note: "Agent 列表：在跑、等你、完成、失败、归档的都有" },
    "agent-form": { route: "#/agents/new", note: "新建 Agent 的表单" },
    "work-orders": { route: "#/work-orders", note: "任务单列表：今天的 #12–#16（在做、等你补充、待接受），已结束一栏是最近 7 天的" },
    "work-orders-all": { route: "#/work-orders?closed=all", note: "任务单列表，已结束一栏看全部（#1–#11：完成、部分完成、失败、取消）" },
    "work-order-detail": {
      route: `#/work-orders/${enc(wo.remember)}`,
      note: "任务单 #12「登录页加记住我」：4 步计划（2 步完成、1 步在等你批准命令、1 步等依赖）、名下两个 Agent、最近动态",
    },
    "work-order-input": { route: `#/work-orders/${enc(wo.release)}`, note: "任务单 #15「准备 v0.3 发布说明」：等你补充（要定的问题、转来的汇报）" },
    "work-order-done": { route: `#/work-orders/${enc(wo.cmb)}`, note: "任务单 #9「导入招商银行 CSV 流水」：已完成，有结果、引用和转来的汇报" },
    inbox: { route: "#/inbox", note: "收件箱：等你处理（命令审批、派联网 Agent、总管和文档管家的提问、联网信息搜集）和通知（今天的未读）" },
    memory: { route: "#/memory", note: "记忆：总管和三个专业 Dot 的记忆、用户档案" },
    "memory-dot": { route: `#/memory/${enc(d.fe)}`, note: "前后端管家的记忆列表（偏好、事实、做法）" },
    "memory-detail": { route: `#/memory/${enc(d.fe)}/${enc(ids.memories.feVitest)}`, note: "一条改过的记忆「测试一律用 vitest，不用 jest」（第 2 版）" },
    "memory-history": { route: `#/memory/${enc(d.fe)}/${enc(ids.memories.feVitest)}?tab=history`, note: "同一条记忆的历史" },
    "memory-profile": { route: "#/memory/profile", note: "用户档案（总管改过一次）" },
    info: { route: "#/info", note: "信息搜集列表：完成、在跑、失败、等你批准的都有" },
    "info-detail": { route: `#/info/${enc(ids.infoTasks.cmb)}`, note: "信息搜集「招商银行导出的 CSV 格式」：已完成，有发现和来源" },
    "info-running": { route: `#/info/${enc(ids.infoTasks.fixtures)}`, note: "信息搜集「fixtures 样本」：一直在跑" },
    hierarchy: { route: "#/hierarchy", note: "组织结构：总管和三个专业 Dot、各自的任务单" },
    settings: { route: "#/settings/general", note: "设置 · 常规（改过的值：并发 Agent 6、每日花费上限 $5 等）" },
    "dot-form": { route: "#/dots/new", note: "新建 Dot 的表单" },
    "settings-dot-item": { route: `#/settings/dots/${enc(d.fe)}`, note: "设置 · Dot · 前后端管家" },
    "settings-project-item": { route: `#/settings/projects/${enc(ids.projects.ledger)}`, note: "设置 · 项目 · 记账本" },
    // ---- 里程碑 4（m4-spec 11.2）：外部智能体的条目、档位、审批、提问，合并前的检查没有沙箱 ----
    "agent-dsh": {
      route: `#/agents/${enc(ag.dsh)}`,
      note: "Agent「读一遍导入流程，列出边界情况」：你在 deepseek-harness 上派的，请求每步审批、实际只读；关不住网（实际联网）；上下文是估算的（约）",
    },
    "agent-spawn-dsh": {
      route: `#/agents/${enc(ag.dshSpawn)}`,
      note: "Agent「核对官网文档里的安装步骤」（文档管家派的 deepseek-harness，只读）：等你批准派出，写着条目、实际联网和要你批准的理由",
    },
    "agent-claude": {
      route: `#/agents/${enc(ag.claudeTests)}`,
      note: "Claude 的 Agent「跑一遍导入的回归测试」（每步审批）：等你批准 pnpm vitest，四个选项（本会话都允许的规则在它的悬停提示里）；花费在详细信息里",
    },
    "drawer-agent-claude": {
      route: `#/dots/${enc(d.tester)}`,
      note: "测试守门员的详情抽屉里点开 Claude 的 Agent「跑一遍导入的回归测试」：智能体、权限，用量是几行普通的名字和值（上下文、轮次、花费）",
      click: DOT_DETAILS,
      script: openDrawerAgent("跑一遍导入的回归测试"),
    },
    "drawer-agent-dsh-spawn": {
      route: `#/dots/${enc(d.docs)}`,
      note: "文档管家的详情抽屉里点开还没派出去的 Agent「核对官网文档里的安装步骤」：等你批准派出，一轮都没跑，不画用量",
      click: DOT_DETAILS,
      script: openDrawerAgent("核对官网文档里的安装步骤"),
    },
    "agent-claude-ask": { route: `#/agents/${enc(ag.claudeAsk)}`, note: "Claude 的 Agent「整理导入的测试样本」：一次问了三个问题，每个问题一组，一起回答" },
    "agent-form-dsh": {
      route: "#/agents/new",
      note: "新建 Agent 的表单：智能体换成 deepseek-harness、档位选每步审批（不支持，标着降为只读；约束强度在整列下面写一次；联网开关开着、不能点）",
      script: PICK_DSH_ASK,
    },
    "merge-skip": {
      route: `#/dots/${enc(d.docs)}`,
      note: "文档管家的详情抽屉：合并记录里招行文档那张任务单的合并停住了（本机没有 Codex，合并前的检查没有沙箱），有「不跑检查直接合并」",
      click: DOT_DETAILS,
      script: SHOW_MERGE_SKIP,
    },
    "merge-skip-confirm": {
      route: `#/dots/${enc(d.docs)}`,
      note: "同一处，点了「不跑检查直接合并」：确认框",
      click: DOT_DETAILS,
      script: `${SHOW_MERGE_SKIP} document.querySelector(".cv-merge-act button")?.click();`,
    },
    // ---- 快捷键（D-278）：改过的键、录键时的冲突和不收的键 ----
    "settings-shortcuts-conflict": {
      route: "#/settings/shortcuts",
      note: "设置 · 快捷键：发送只留 Ctrl+Enter（恢复默认）、聚焦输入框是 /、收起侧栏 Ctrl+B、收件箱 Alt+I、关闭抽屉清空（未设置）；记忆一行录了 Alt+I：已用于“收件箱”，问改用在这里",
      script: shortcutsScript(
        { "composer.send": ["Mod+Enter"], "composer.focus": ["/"], "drawer.close": [], "sidebar.toggle": ["Ctrl+B"], "nav.inbox": ["Alt+I"], "nav.agents": ["Alt+A", "F2"] },
        "nav.memory",
        { key: "i", code: "KeyI", altKey: true },
      ),
    },
    "settings-shortcuts-refused": {
      route: "#/settings/shortcuts",
      note: "设置 · 快捷键：给发送消息录键时按了 K（会打出字），这一行下面红字说不收，录键框还开着",
      script: shortcutsScript({}, "composer.send", { key: "k", code: "KeyK" }),
    },
    "settings-shortcuts-reset-conflict": {
      route: "#/settings/shortcuts",
      note: "设置 · 快捷键：Esc 改用在了“设置”上、关闭抽屉没键；点关闭抽屉的恢复默认：Esc 已用于“设置”，问改用在这里（不悄悄让两个动作都是 Esc）",
      script: shortcutsResetScript({ "drawer.close": [], "nav.settings": ["Escape"] }, "drawer.close"),
    },
  };
  for (const s of SETTINGS_SECTIONS) states[`settings-${s}`] = { route: `#/settings/${s}`, note: `设置 · ${s}` };
  return states;
}

/** 不写名字时截的那些（每个都截浅色、深色）。 */
export const DEFAULT_STATES = [
  "dot",
  "dot-drawer",
  "chief",
  "agent",
  "work-orders",
  "work-order-detail",
  "inbox",
  "memory",
  "memory-detail",
  "info",
  "hierarchy",
  "settings",
  ...SETTINGS_SECTIONS.map((s) => `settings-${s}`).filter((s) => s !== "settings-general"),
  "agent-form",
  "dot-form",
  "agent-dsh",
  "agent-spawn-dsh",
  "agent-claude",
  "agent-claude-ask",
  "drawer-agent-claude",
  "drawer-agent-dsh-spawn",
  "agent-form-dsh",
  "merge-skip",
  "merge-skip-confirm",
  "settings-shortcuts-conflict",
  "settings-shortcuts-refused",
  "settings-shortcuts-reset-conflict",
];
