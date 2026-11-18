// SPDX-License-Identifier: GPL-3.0-or-later
// 快捷键（D-278）：能改键的动作和它们的默认键、键的写法（"Mod+Enter"）、按键和键的比对、显示，
// 以及你改过的键：只存在这个浏览器的 localStorage 的 opendots-keybindings（和主题一样，不进服务端的设置），
// 只存改过的动作，别的标签页改了这一页跟着变。
// 设置的"快捷键"页（pages/settings/ShortcutsSettings.tsx）改它们；输入框（components/Composer.tsx）、
// 抽屉（components/Drawer.tsx）、全局按键（lib/globalKeys.ts）照它们响应。
// 菜单、对话框、单选组、数字框里的方向键、Home/End、Esc、Tab 是控件自己的，固定，不在这里。
import { useSyncExternalStore } from "react";
import { kbText } from "../i18n/zh.ts";

// ---------- 动作 ----------

export type NavActionId =
  | "nav.newDot"
  | "nav.hierarchy"
  | "nav.workOrders"
  | "nav.agents"
  | "nav.inbox"
  | "nav.info"
  | "nav.memory"
  | "nav.settings";
export type ActionId = "composer.send" | "composer.focus" | "drawer.close" | "sidebar.toggle" | NavActionId;
/** 设置页里分的组：输入框、界面、跳转。 */
export type ActionGroup = "composer" | "ui" | "nav";
/** composer：只在输入框里按才算（输入框自己处理）；global：整页都算（lib/globalKeys.ts、开着的抽屉）。 */
export type ActionScope = "composer" | "global";

/**
 * 一个键：修饰键和键用 + 连起来，比如 "Mod+Enter"、"Shift+Enter"、"Ctrl+Shift+K"、"Alt+1"、"Escape"、"/"。
 * 修饰键有 Ctrl、Alt、Shift、Meta 和 Mod；Mod 在 Mac 上是 ⌘（Meta），别处是 Ctrl。
 * 默认键用 Mod；录下来的键存实际按的修饰键。
 */
export type Binding = string;

export interface KeyAction {
  id: ActionId;
  label: string;
  group: ActionGroup;
  scope: ActionScope;
  defaults: readonly Binding[];
}

const navAction = (id: NavActionId): KeyAction => ({ id, label: kbText.actions[id], group: "nav", scope: "global", defaults: [] });

/** 所有动作（设置页按这个顺序列）。新加的动作默认不设键，免得和浏览器、输入法的习惯撞。 */
export const KEY_ACTIONS: readonly KeyAction[] = [
  // 发送：Enter 和 Ctrl/⌘+Enter（D-276 成了默认值）。Mac 上 ⌘Enter、⌃Enter 都发（D-276 时就这样）；
  // 别处 Ctrl+Enter 就是 Mod+Enter，只算一个（显示用 shownBindings 去重）
  { id: "composer.send", label: kbText.actions["composer.send"], group: "composer", scope: "composer", defaults: ["Enter", "Mod+Enter", "Ctrl+Enter"] },
  { id: "composer.focus", label: kbText.actions["composer.focus"], group: "composer", scope: "global", defaults: [] },
  { id: "drawer.close", label: kbText.actions["drawer.close"], group: "ui", scope: "global", defaults: ["Escape"] },
  { id: "sidebar.toggle", label: kbText.actions["sidebar.toggle"], group: "ui", scope: "global", defaults: [] },
  navAction("nav.newDot"),
  navAction("nav.hierarchy"),
  navAction("nav.workOrders"),
  navAction("nav.agents"),
  navAction("nav.inbox"),
  navAction("nav.info"),
  navAction("nav.memory"),
  navAction("nav.settings"),
];

export const ACTION_GROUPS: readonly ActionGroup[] = ["composer", "ui", "nav"];

const BY_ID = new Map<string, KeyAction>(KEY_ACTIONS.map((a) => [a.id, a]));

export function isActionId(s: string): s is ActionId {
  return BY_ID.has(s);
}

export function actionOf(id: ActionId): KeyAction {
  const a = BY_ID.get(id);
  if (!a) throw new Error(`没有这个快捷键动作：${id}`);
  return a;
}

// ---------- 平台（只在这里判断，测试直接传 platform） ----------

/** mac：Mod 是 ⌘，显示用 ⌘ ⌥ ⇧ ⌃；other：Mod 是 Ctrl，显示用 Ctrl、Alt、Shift。 */
export type Platform = "mac" | "other";

interface NavigatorLike {
  platform?: string;
  userAgent?: string;
  userAgentData?: { platform?: string };
}

export function detectPlatform(nav: NavigatorLike | undefined): Platform {
  const s = nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(s) ? "mac" : "other";
}

let platformCache: Platform | null = null;

/** 这个浏览器在哪个平台上（第一次用时判断一次）。 */
export function currentPlatform(): Platform {
  platformCache ??= detectPlatform(typeof navigator === "undefined" ? undefined : (navigator as NavigatorLike));
  return platformCache;
}

// ---------- 键的写法 ----------

type Mod = "Mod" | "Ctrl" | "Alt" | "Shift" | "Meta";
/** 写出来时修饰键的顺序（和 Mac 上 ⌃⌥⇧⌘ 的顺序一样，Mod 在最前）。 */
const MOD_ORDER: readonly Mod[] = ["Mod", "Ctrl", "Alt", "Shift", "Meta"];

const MOD_NAMES: Record<string, Mod> = {
  mod: "Mod",
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
};

const KEY_ALIASES: Record<string, string> = {
  enter: "Enter",
  return: "Enter",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "Space",
  spacebar: "Space",
  " ": "Space",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
};

function normalizeKey(k: string): string | null {
  if (k === "") return null;
  const alias = KEY_ALIASES[k.toLowerCase()];
  if (alias) return alias;
  if (/^f([1-9]|1\d|2[0-4])$/i.test(k)) return k.toUpperCase();
  if (/\s/.test(k)) return null;
  return /^[a-z]$/.test(k) ? k.toUpperCase() : k;
}

interface ParsedBinding {
  mods: ReadonlySet<Mod>;
  key: string;
}

/** 读一个键；写法不对（不认识的修饰键、没有键）返回 null。修饰键不分大小写，单个字母一律大写。"Ctrl++" 是 Ctrl 加 + 键。 */
export function parseBinding(s: string): ParsedBinding | null {
  if (typeof s !== "string" || s.length === 0 || s.length > 48) return null;
  const parts = s.split("+");
  let rawKey = parts.pop() ?? "";
  if (rawKey === "" && parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
    rawKey = "+";
  }
  const key = normalizeKey(rawKey);
  if (!key) return null;
  const mods = new Set<Mod>();
  for (const p of parts) {
    const m = MOD_NAMES[p.trim().toLowerCase()];
    if (!m) return null;
    mods.add(m);
  }
  return { mods, key };
}

/** 整理成统一的写法（修饰键按 Mod、Ctrl、Alt、Shift、Meta 排，Mod 保留不换）。 */
export function canonicalBinding(s: string): Binding | null {
  const p = parseBinding(s);
  if (!p) return null;
  return [...MOD_ORDER.filter((m) => p.mods.has(m)), p.key].join("+");
}

/** 按平台换掉 Mod 之后的样子：比对、查重都用它。 */
export interface KeyCombo {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

export function resolveBinding(s: string, platform: Platform): KeyCombo | null {
  const p = parseBinding(s);
  if (!p) return null;
  const mod = p.mods.has("Mod");
  return {
    ctrl: p.mods.has("Ctrl") || (mod && platform !== "mac"),
    alt: p.mods.has("Alt"),
    shift: p.mods.has("Shift"),
    meta: p.mods.has("Meta") || (mod && platform === "mac"),
    key: p.key,
  };
}

/** 一个组合的统一写法（没有 Mod，只有实际的修饰键）："Ctrl+Shift+K"。录下来的键就存这个。 */
export function comboId(c: KeyCombo): Binding {
  const parts: string[] = [];
  if (c.ctrl) parts.push("Ctrl");
  if (c.alt) parts.push("Alt");
  if (c.shift) parts.push("Shift");
  if (c.meta) parts.push("Meta");
  parts.push(c.key);
  return parts.join("+");
}

/** 键在这个平台上实际是哪个组合（写法不对返回 null）。 */
export function bindingId(s: string, platform: Platform): string | null {
  const c = resolveBinding(s, platform);
  return c ? comboId(c) : null;
}

// ---------- 按键 ----------

/** 判断一次按键用到的几样（KeyboardEvent 的子集，便于测试）。 */
export interface KeyInput {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  /** 输入法正在组词。 */
  isComposing?: boolean;
  /** 组词时有的浏览器只给 keyCode 229。 */
  keyCode?: number;
  /** 按住不放时的重复按键。 */
  repeat?: boolean;
}

/** React 的按键事件换成 KeyInput（isComposing 在 nativeEvent 上）。 */
export function keyInputOf(e: Omit<KeyInput, "isComposing"> & { nativeEvent: { isComposing: boolean } }): KeyInput {
  return {
    key: e.key,
    code: e.code,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    shiftKey: e.shiftKey,
    metaKey: e.metaKey,
    isComposing: e.nativeEvent.isComposing,
    keyCode: e.keyCode,
    repeat: e.repeat,
  };
}

/** 输入法正在组词（这时按的 Enter、数字是选词，一律不当快捷键）。 */
export function isComposingKey(e: KeyInput): boolean {
  return !!e.isComposing || e.keyCode === 229;
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "OS", "Super", "Hyper", "Fn", "FnLock", "CapsLock", "NumLock", "ScrollLock", "Symbol", "SymbolLock"]);

/** 只按了一个修饰键（录键时接着等）。 */
export function isModifierOnly(e: Pick<KeyInput, "key">): boolean {
  return MODIFIER_KEYS.has(e.key);
}

/** 符号键按位置（code）认：Shift、Alt、键盘布局打出别的字时还是同一个键。 */
const CODE_KEYS: Record<string, string> = {
  Slash: "/",
  Backslash: "\\",
  Comma: ",",
  Period: ".",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  Space: "Space",
};

const NAMED_KEYS = new Set([
  "Enter",
  "Escape",
  "Tab",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/**
 * 按的是哪个键：字母、数字、常用符号按 code（KeyA → "A"，Digit1 → "1"，Slash → "/"），按着 Shift、Alt 也不变；
 * Enter、Esc、方向键、F1–F12 这些按 key；别的照 key。
 */
export function eventKey(e: Pick<KeyInput, "key" | "code">): string {
  const code = e.code ?? "";
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1]!;
  const digit = /^Digit(\d)$/.exec(code);
  if (digit) return digit[1]!;
  const sym = CODE_KEYS[code];
  if (sym) return sym;
  if (e.key === " ") return "Space";
  if (e.key === "Esc") return "Escape";
  if (NAMED_KEYS.has(e.key) || /^F([1-9]|1[0-2])$/.test(e.key)) return e.key;
  return /^[a-z]$/.test(e.key) ? e.key.toUpperCase() : e.key;
}

export function eventCombo(e: KeyInput): KeyCombo {
  return { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, key: eventKey(e) };
}

/** 这次按键是不是这个键：修饰键要一个不差（"Enter" 不算 Shift+Enter、Ctrl+Enter）。 */
export function matchesBinding(b: Binding, e: KeyInput, platform: Platform): boolean {
  const id = bindingId(b, platform);
  return id !== null && id === comboId(eventCombo(e));
}

/** 会打出字的键：字母、数字、符号、空格。 */
export function isCharacterKey(key: string): boolean {
  return key === "Space" || [...key].length === 1;
}

/** 不带 Ctrl、Alt、Meta 时会打出字（在输入框里按就是打字）。 */
export function typesText(c: KeyCombo): boolean {
  return !c.ctrl && !c.alt && !c.meta && isCharacterKey(c.key);
}

// ---------- 显示 ----------

const KEY_LABELS: Record<string, string> = {
  Escape: "Esc",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

export function keyLabel(key: string): string {
  return KEY_LABELS[key] ?? key;
}

/** 给人看的写法：Mac 上 "⇧⌘K"、"⌘Enter"，别处 "Ctrl+Shift+K"、"Ctrl+Enter"。Mod 在 Mac 上显示成 ⌘，别处是 Ctrl。 */
export function formatBinding(b: Binding, platform: Platform): string {
  const c = resolveBinding(b, platform);
  if (!c) return b;
  const key = keyLabel(c.key);
  if (platform === "mac") return `${c.ctrl ? "⌃" : ""}${c.alt ? "⌥" : ""}${c.shift ? "⇧" : ""}${c.meta ? "⌘" : ""}${key}`;
  const parts: string[] = [];
  if (c.ctrl) parts.push("Ctrl");
  if (c.alt) parts.push("Alt");
  if (c.shift) parts.push("Shift");
  if (c.meta) parts.push("Meta");
  parts.push(key);
  return parts.join("+");
}

// ---------- 你改过的键 ----------

/** 改过的动作 → 它现在的键；空数组是"不设键"，没有这一项就是默认键。 */
export type Overrides = Partial<Record<ActionId, readonly Binding[]>>;
/** 每个动作现在的键（改过的用改过的，没改的用默认）。 */
export type BindingMap = Readonly<Record<ActionId, readonly Binding[]>>;

export const KEYBINDINGS_KEY = "opendots-keybindings";

function uniqueBy<T>(list: readonly T[], keyOf: (x: T) => string | null): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of list) {
    const k = keyOf(x);
    if (k === null || seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

/** 读存着的改动；读不成 JSON、不是对象都当没改过；某个动作的值不对（不是一列写法对的键）就那个动作用默认键。 */
export function parseOverrides(raw: string | null): Overrides {
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Overrides = {};
  for (const [k, list] of Object.entries(v)) {
    if (!isActionId(k) || !Array.isArray(list)) continue;
    const keys = list.map((s: unknown) => (typeof s === "string" ? canonicalBinding(s) : null));
    if (keys.some((s) => s === null)) continue;
    out[k] = uniqueBy(keys as Binding[], (s) => s);
  }
  return out;
}

export function bindingsOf(overrides: Overrides, id: ActionId): readonly Binding[] {
  return overrides[id] ?? actionOf(id).defaults;
}

/** 设置页一行显示的键：同一个组合（按这个平台算）只留第一个，比如别处的 Mod+Enter 和 Ctrl+Enter。 */
export function shownBindings(overrides: Overrides, id: ActionId, platform: Platform): readonly Binding[] {
  return uniqueBy(bindingsOf(overrides, id), (b) => bindingId(b, platform));
}

export function resolveBindings(overrides: Overrides): BindingMap {
  return Object.fromEntries(KEY_ACTIONS.map((a) => [a.id, bindingsOf(overrides, a.id)])) as Record<ActionId, readonly Binding[]>;
}

function idSet(list: readonly Binding[], platform: Platform): Set<string> {
  return new Set(list.map((b) => bindingId(b, platform)).filter((x): x is string => x !== null));
}

/** 这个动作现在的键和默认的不一样（按这个平台比，不管顺序）：设置页那一行出现"恢复默认"。 */
export function differsFromDefault(overrides: Overrides, id: ActionId, platform: Platform): boolean {
  const o = overrides[id];
  if (!o) return false;
  const a = idSet(o, platform);
  const d = idSet(actionOf(id).defaults, platform);
  return a.size !== d.size || [...a].some((x) => !d.has(x));
}

/**
 * 存之前、读出来以后整理：去掉不认识的动作、重复的键，和默认一样的就不存。
 * 一个键只给一个动作（按这个平台算）：改过的动作先占（按动作表的顺序），没改过的动作的默认键被别的动作占了就去掉。
 * 设置页自己不会存出这种重复（冲突先问）；存着的数据有重复时（手改的、旧版本留下的），这样显示的键和按下去触发的一致。
 */
export function pruneOverrides(overrides: Overrides, platform: Platform): Overrides {
  const owner = new Map<string, ActionId>();
  const claim = (id: ActionId) => (b: Binding) => {
    const k = bindingId(b, platform);
    if (k === null) return false;
    const o = owner.get(k);
    if (o !== undefined && o !== id) return false;
    owner.set(k, id);
    return true;
  };
  const lists = new Map<ActionId, Binding[]>();
  for (const a of KEY_ACTIONS) {
    const list = overrides[a.id];
    if (list) lists.set(a.id, list.filter(claim(a.id)));
  }
  for (const a of KEY_ACTIONS) {
    if (overrides[a.id]) continue;
    const kept = a.defaults.filter(claim(a.id));
    if (kept.length < a.defaults.length) lists.set(a.id, kept);
  }
  const out: Overrides = {};
  for (const a of KEY_ACTIONS) {
    const list = lists.get(a.id);
    if (!list) continue;
    const clean = uniqueBy(list, (b) => bindingId(b, platform));
    if (differsFromDefault({ [a.id]: clean }, a.id, platform)) out[a.id] = clean;
  }
  return out;
}

export interface KeybindingState {
  overrides: Overrides;
  bindings: BindingMap;
}

const stateOf = (overrides: Overrides): KeybindingState => ({ overrides, bindings: resolveBindings(overrides) });

/** 一个键都没改过。 */
export const DEFAULT_KEYBINDINGS: KeybindingState = stateOf({});

/** 存改动的地方（浏览器里是 window；测试给一个假的）。 */
export interface StorageHost {
  storage(): Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** 别的标签页改了 localStorage（key 为 null 是整个清空）。 */
  onStorage(listener: (key: string | null) => void): void;
}

export interface KeybindingStore {
  get(): KeybindingState;
  set(next: Overrides): void;
  subscribe(cb: () => void): () => void;
}

export function createKeybindingStore(host: StorageHost, platform: () => Platform = currentPlatform): KeybindingStore {
  const listeners = new Set<() => void>();
  let state: KeybindingState | null = null;
  let bound = false;
  const read = (): KeybindingState => {
    let raw: string | null = null;
    try {
      raw = host.storage().getItem(KEYBINDINGS_KEY);
    } catch {
      // 隐私模式下读不了：用默认键
    }
    return stateOf(pruneOverrides(parseOverrides(raw), platform()));
  };
  const emit = () => {
    for (const l of Array.from(listeners)) l();
  };
  const bind = () => {
    if (bound) return;
    bound = true;
    // 别的标签页改了快捷键，这一页跟着变
    host.onStorage((key) => {
      if (key !== KEYBINDINGS_KEY && key !== null) return;
      state = read();
      emit();
    });
  };
  return {
    get() {
      bind();
      state ??= read();
      return state;
    },
    set(next) {
      const clean = pruneOverrides(next, platform());
      try {
        if (Object.keys(clean).length > 0) host.storage().setItem(KEYBINDINGS_KEY, JSON.stringify(clean));
        else host.storage().removeItem(KEYBINDINGS_KEY);
      } catch {
        // 隐私模式下存不了，只在这一页生效
      }
      state = stateOf(clean);
      emit();
    },
    subscribe(cb) {
      bind();
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}

const browserHost: StorageHost = {
  storage: () => window.localStorage,
  onStorage: (listener) => window.addEventListener("storage", (e) => listener(e.key)),
};

let store: KeybindingStore | null = null;
function defaultStore(): KeybindingStore {
  store ??= createKeybindingStore(browserHost);
  return store;
}

const serverSnapshot = (): KeybindingState => DEFAULT_KEYBINDINGS;

/** 组件用：现在的键（改了马上重画）。 */
export function useKeybindings(): KeybindingState {
  const s = defaultStore();
  return useSyncExternalStore(s.subscribe, s.get, serverSnapshot);
}

/** 不在组件里用（按键的监听）：现在的键。 */
export function currentKeybindings(): KeybindingState {
  return typeof window === "undefined" ? DEFAULT_KEYBINDINGS : defaultStore().get();
}

/** 存改动（整理后存，和默认一样的不存）、通知用到的组件。 */
export function setKeybindingOverrides(next: Overrides): void {
  defaultStore().set(next);
}

// ---------- 输入框：发送 ----------

/**
 * 这次按键要不要发送：输入法组词时一律不发；别的按键和"发送消息"的键一个不差才发。
 * 没对上的 Enter 组合（比如 Shift+Enter）不管，留给输入框自己（换行）。按住不放的重复按键也算对上（输入框吞掉它，不再发）。
 */
export function isSendKey(e: KeyInput, bindings: readonly Binding[], platform: Platform): boolean {
  if (isComposingKey(e)) return false;
  return bindings.some((b) => matchesBinding(b, e, platform));
}

/** 输入框下面那行说明，跟着"发送消息"的键走。 */
export function sendHint(bindings: readonly Binding[], platform: Platform): string {
  if (bindings.length === 0) return kbText.sendButtonOnly;
  const ids = idSet(bindings, platform);
  if (ids.has("Enter") && !ids.has("Shift+Enter")) return kbText.sendEnter;
  return kbText.sendKeys(uniqueBy(bindings.map((b) => formatBinding(b, platform)), (s) => s));
}

// ---------- 全局动作 ----------

export interface GlobalKeyEnv {
  bindings: BindingMap;
  platform: Platform;
  /** 焦点在输入框、多行输入、下拉框或可编辑区域里。 */
  inEditable: boolean;
  /** 开着确认框（dialog[open]）。 */
  dialogOpen: boolean;
  /** 设置页正在录键。 */
  recording: boolean;
}

export type GlobalKeyInput = KeyInput & { defaultPrevented?: boolean };

/**
 * 这次按键该触发哪个全局动作（没有返回 null）。不触发的情况：
 * 别人已经处理过（defaultPrevented，比如菜单自己的 Esc）、输入法组词、按住不放的重复、开着确认框、设置页在录键；
 * 焦点在输入框里时，不带 Ctrl、Alt、Meta 会打出字的键（字母、数字、符号、空格，带不带 Shift）也不触发，Esc、F 键照样触发。
 */
export function globalActionFor(e: GlobalKeyInput, env: GlobalKeyEnv): ActionId | null {
  if (e.defaultPrevented || e.repeat || isComposingKey(e) || isModifierOnly(e)) return null;
  if (env.recording || env.dialogOpen) return null;
  const combo = eventCombo(e);
  const id = comboId(combo);
  for (const a of KEY_ACTIONS) {
    if (a.scope !== "global") continue;
    if (!env.bindings[a.id].some((b) => bindingId(b, env.platform) === id)) continue;
    if (env.inEditable && typesText(combo)) return null;
    return a.id;
  }
  return null;
}

/** 焦点所在的元素能打字：input、textarea、select 或 contenteditable。 */
export function isEditableTarget(t: unknown): boolean {
  if (!t || typeof t !== "object") return false;
  const el = t as { tagName?: unknown; isContentEditable?: unknown };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

let recordingCount = 0;

/** 设置页开始录键：全局快捷键先不响应。返回结束录键的函数（重复调用无害）。 */
export function beginRecording(): () => void {
  recordingCount++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    recordingCount--;
  };
}

export function isRecording(): boolean {
  return recordingCount > 0;
}

/** 浏览器里：这次按键现在该触发哪个全局动作。 */
export function globalActionForEvent(e: KeyboardEvent): ActionId | null {
  return globalActionFor(e, {
    bindings: currentKeybindings().bindings,
    platform: currentPlatform(),
    inEditable: isEditableTarget(e.target),
    dialogOpen: document.querySelector("dialog[open]") !== null,
    recording: isRecording(),
  });
}

// ---------- 设置页：录键 ----------

/** 浏览器自己用、网页收不到的组合（按这个平台换掉 Mod 再比）。 */
export const BROWSER_COMBOS: readonly Binding[] = ["Mod+W", "Mod+T", "Mod+N", "Mod+Shift+N", "Mod+Shift+T", "Mod+Q", "Ctrl+Tab", "Ctrl+Shift+Tab", "Alt+F4"];

/** 用来操作网页的键（按按钮、滚动、移动光标）：全局动作不带 Ctrl、Alt、Meta 时不收。 */
const PAGE_KEYS = new Set(["Enter", "Space", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Backspace", "Delete"]);

export type BindingCheck =
  /** 可以加。 */
  | { kind: "ok" }
  /** 这一行已经有了：不理。 */
  | { kind: "same" }
  | { kind: "refused"; reason: string }
  /** 已经给了别的动作。 */
  | { kind: "conflict"; otherId: ActionId };

/** 录到的组合能不能加到这个动作上（规则见设置页；比较都按这个平台换掉 Mod 之后）。 */
export function checkCombo(id: ActionId, c: KeyCombo, overrides: Overrides, platform: Platform): BindingCheck {
  const cid = comboId(c);
  const has = (list: readonly Binding[]) => list.some((b) => bindingId(b, platform) === cid);
  if (has(bindingsOf(overrides, id))) return { kind: "same" };
  const plain = !c.ctrl && !c.alt && !c.meta;
  const action = actionOf(id);
  if (action.scope === "composer" && plain && isCharacterKey(c.key)) return { kind: "refused", reason: kbText.typesText };
  if (action.scope === "global" && plain && PAGE_KEYS.has(c.key)) {
    return { kind: "refused", reason: kbText.operatesPage(platform === "mac" ? "⌘、⌥ 或 ⌃" : "Ctrl 或 Alt") };
  }
  if (has(BROWSER_COMBOS)) return { kind: "refused", reason: kbText.browserKeeps };
  for (const other of KEY_ACTIONS) {
    if (other.id !== id && has(bindingsOf(overrides, other.id))) return { kind: "conflict", otherId: other.id };
  }
  return { kind: "ok" };
}

/** 一个已经给了别的动作的键，和占着它的动作。 */
export interface TakenKey {
  binding: Binding;
  otherId: ActionId;
}

/** 这些键里已经给了 id 以外的动作的（同一个组合只算一次）。 */
export function takenElsewhere(id: ActionId, list: readonly Binding[], overrides: Overrides, platform: Platform): TakenKey[] {
  const out: TakenKey[] = [];
  for (const b of uniqueBy(list, (x) => bindingId(x, platform))) {
    const bid = bindingId(b, platform);
    const other = KEY_ACTIONS.find((a) => a.id !== id && bindingsOf(overrides, a.id).some((x) => bindingId(x, platform) === bid));
    if (other) out.push({ binding: b, otherId: other.id });
  }
  return out;
}

export function addBinding(overrides: Overrides, id: ActionId, b: Binding): Overrides {
  return { ...overrides, [id]: [...bindingsOf(overrides, id), b] };
}

export function removeBinding(overrides: Overrides, id: ActionId, b: Binding, platform: Platform): Overrides {
  const target = bindingId(b, platform);
  return { ...overrides, [id]: bindingsOf(overrides, id).filter((x) => bindingId(x, platform) !== target) };
}

export function resetBinding(overrides: Overrides, id: ActionId): Overrides {
  const out = { ...overrides };
  delete out[id];
  return out;
}

/** 录键时单按 Tab、Shift+Tab 不录：照常把焦点移走（等于取消），只用键盘也出得来。 */
export function capturesKey(e: KeyInput): boolean {
  return !(e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey);
}

/** 要用的键已经给了别的动作：停下来问要不要改用在这里（写在 id 那一行下面）。 */
export type KeyConflict =
  /** 录到的键（binding）已经给了 otherId。 */
  | { kind: "add"; id: ActionId; binding: Binding; otherId: ActionId }
  /** 这一行恢复默认：默认键里有的已经给了别的动作。 */
  | { kind: "reset"; id: ActionId; taken: readonly TakenKey[] };

/** 冲突里被别的动作占着的键（录键时就是录到的那一个）。 */
export function takenKeys(c: KeyConflict): readonly TakenKey[] {
  return c.kind === "add" ? [{ binding: c.binding, otherId: c.otherId }] : c.taken;
}

export interface RecorderState {
  /** 正在录哪个动作的键。 */
  recording: ActionId | null;
  /** 刚录到的键不收的原因（写在那一行下面，接着录）。 */
  refused: string | null;
  /** 录到的键、恢复默认要用的键已经给了别的动作：问要不要改用在这里。 */
  conflict: KeyConflict | null;
}

export const RECORDER_IDLE: RecorderState = { recording: null, refused: null, conflict: null };

export type RecorderEvent =
  /** 点了"添加"。 */
  | { type: "start"; id: ActionId }
  /** 点了"取消"或焦点移走。 */
  | { type: "cancel" }
  /** 录键时按的键。 */
  | { type: "key"; input: KeyInput }
  /** 键已经给了别的动作：点了"改用在这里"（从别的动作上去掉，再加上或恢复默认）。 */
  | { type: "moveHere" }
  /** 键已经给了别的动作：点了"取消"（什么都不改）。 */
  | { type: "keepThere" }
  /** 点了键旁边的 ×。 */
  | { type: "remove"; id: ActionId; binding: Binding }
  /** 一行的"恢复默认"。 */
  | { type: "reset"; id: ActionId }
  /** "全部恢复默认"（确认之后）。 */
  | { type: "resetAll" };

/**
 * 设置页录键的一步：给现在的状态和改动、一个事件，得到新的状态和改动（改动整理过，和存的一样；没变时还是原来那个对象）。
 * 录到的键：只按了修饰键、输入法组词时接着等；这一行已经有的不理；不收的写原因、接着录；已经给了别的动作的停下来问；别的加上。
 * 一行恢复默认时，默认键有的已经给了别的动作（之前"改用在这里"挪过去的）也停下来问，免得一个键落在两个动作上。
 */
export function recorderStep(
  state: RecorderState,
  ev: RecorderEvent,
  overrides: Overrides,
  platform: Platform,
): { state: RecorderState; overrides: Overrides } {
  const keep = (s: RecorderState) => ({ state: s, overrides });
  const change = (s: RecorderState, next: Overrides) => ({ state: s, overrides: pruneOverrides(next, platform) });
  switch (ev.type) {
    case "start":
      return keep({ recording: ev.id, refused: null, conflict: null });
    case "cancel":
      return state.recording ? keep({ ...state, recording: null, refused: null }) : keep(state);
    case "key": {
      const id = state.recording;
      if (!id || isComposingKey(ev.input) || isModifierOnly(ev.input)) return keep(state);
      const combo = eventCombo(ev.input);
      const check = checkCombo(id, combo, overrides, platform);
      switch (check.kind) {
        case "same":
          return keep(RECORDER_IDLE);
        case "refused":
          return keep({ ...state, refused: check.reason });
        case "conflict":
          return keep({ recording: null, refused: null, conflict: { kind: "add", id, binding: comboId(combo), otherId: check.otherId } });
        case "ok":
          return change(RECORDER_IDLE, addBinding(overrides, id, comboId(combo)));
      }
      return keep(state);
    }
    case "moveHere": {
      const c = state.conflict;
      if (!c) return keep(state);
      let next = overrides;
      for (const k of takenKeys(c)) next = removeBinding(next, k.otherId, k.binding, platform);
      return change(RECORDER_IDLE, c.kind === "add" ? addBinding(next, c.id, c.binding) : resetBinding(next, c.id));
    }
    case "keepThere":
      return keep({ ...state, conflict: null });
    case "remove":
      return change({ ...state, conflict: null }, removeBinding(overrides, ev.id, ev.binding, platform));
    case "reset": {
      const taken = takenElsewhere(ev.id, actionOf(ev.id).defaults, overrides, platform);
      if (taken.length > 0) return keep({ recording: null, refused: null, conflict: { kind: "reset", id: ev.id, taken } });
      return change({ ...state, conflict: null }, resetBinding(overrides, ev.id));
    }
    case "resetAll":
      return change(RECORDER_IDLE, {});
  }
}
