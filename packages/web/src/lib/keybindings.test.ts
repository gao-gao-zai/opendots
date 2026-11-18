// SPDX-License-Identifier: GPL-3.0-or-later
// 快捷键（D-278）：键的写法、显示和比对，Mod 按平台换，按位置认键，输入法和按住不放，
// 存在 localStorage 里的改动（坏数据、别的标签页改了），录键的规则，全局动作什么时候响应。
import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_COMBOS,
  KEYBINDINGS_KEY,
  KEY_ACTIONS,
  RECORDER_IDLE,
  bindingId,
  canonicalBinding,
  checkCombo,
  createKeybindingStore,
  detectPlatform,
  differsFromDefault,
  eventKey,
  formatBinding,
  globalActionFor,
  isEditableTarget,
  matchesBinding,
  parseBinding,
  parseOverrides,
  pruneOverrides,
  recorderStep,
  resolveBinding,
  resolveBindings,
  capturesKey,
  beginRecording,
  isRecording,
} from "./keybindings.ts";
import type { ActionId, GlobalKeyEnv, GlobalKeyInput, KeyInput, Overrides, Platform, RecorderEvent, RecorderState, StorageHost } from "./keybindings.ts";

const press = (key: string, code: string, over: Partial<KeyInput> = {}): KeyInput => ({
  key,
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  isComposing: false,
  keyCode: 0,
  ...over,
});

describe("键的写法", () => {
  it("读修饰键和键；修饰键不分大小写，单个字母大写", () => {
    expect(canonicalBinding("Mod+Enter")).toBe("Mod+Enter");
    expect(canonicalBinding("shift+ctrl+k")).toBe("Ctrl+Shift+K");
    expect(canonicalBinding("Alt+1")).toBe("Alt+1");
    expect(canonicalBinding("Esc")).toBe("Escape");
    expect(canonicalBinding("/")).toBe("/");
    expect(canonicalBinding("Ctrl++")).toBe("Ctrl++");
    expect(canonicalBinding("f5")).toBe("F5");
    expect(canonicalBinding("Mod+Shift+N")).toBe("Mod+Shift+N");
  });

  it("写法不对的返回 null", () => {
    expect(parseBinding("")).toBeNull();
    expect(parseBinding("Ctrl+")).toBeNull();
    expect(parseBinding("Hyper+K")).toBeNull();
    expect(parseBinding("Ctrl+hello world")).toBeNull();
  });

  it("Mod 在 Mac 上是 ⌘（Meta），别处是 Ctrl", () => {
    expect(resolveBinding("Mod+Enter", "mac")).toEqual({ ctrl: false, alt: false, shift: false, meta: true, key: "Enter" });
    expect(resolveBinding("Mod+Enter", "other")).toEqual({ ctrl: true, alt: false, shift: false, meta: false, key: "Enter" });
    expect(bindingId("Mod+Shift+T", "mac")).toBe("Shift+Meta+T");
    expect(bindingId("Mod+Shift+T", "other")).toBe("Ctrl+Shift+T");
  });

  it("显示：Mac 用 ⌘ ⌥ ⇧ ⌃，别处用 Ctrl、Alt、Shift；键用 Enter、Esc、↑", () => {
    expect(formatBinding("Mod+Enter", "mac")).toBe("⌘Enter");
    expect(formatBinding("Mod+Enter", "other")).toBe("Ctrl+Enter");
    expect(formatBinding("Ctrl+Alt+Shift+Meta+K", "mac")).toBe("⌃⌥⇧⌘K");
    expect(formatBinding("Ctrl+Shift+K", "other")).toBe("Ctrl+Shift+K");
    expect(formatBinding("Escape", "other")).toBe("Esc");
    expect(formatBinding("Alt+ArrowUp", "other")).toBe("Alt+↑");
    expect(formatBinding("Escape", "mac")).toBe("Esc");
  });

  it("平台只在一处判断", () => {
    expect(detectPlatform({ platform: "MacIntel" })).toBe("mac");
    expect(detectPlatform({ userAgentData: { platform: "macOS" } })).toBe("mac");
    expect(detectPlatform({ userAgent: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)" })).toBe("mac");
    expect(detectPlatform({ platform: "Win32" })).toBe("other");
    expect(detectPlatform({ platform: "Linux x86_64" })).toBe("other");
    expect(detectPlatform(undefined)).toBe("other");
  });
});

describe("按键和键的比对", () => {
  it("修饰键要一个不差：Enter 不算 Shift+Enter、Ctrl+Enter", () => {
    expect(matchesBinding("Enter", press("Enter", "Enter"), "other")).toBe(true);
    expect(matchesBinding("Enter", press("Enter", "Enter", { shiftKey: true }), "other")).toBe(false);
    expect(matchesBinding("Enter", press("Enter", "Enter", { ctrlKey: true }), "other")).toBe(false);
    expect(matchesBinding("Mod+Enter", press("Enter", "Enter", { ctrlKey: true, shiftKey: true }), "other")).toBe(false);
  });

  it("Mod+K：Mac 上是 ⌘K，别处是 Ctrl+K", () => {
    const cmdK = press("k", "KeyK", { metaKey: true });
    const ctrlK = press("k", "KeyK", { ctrlKey: true });
    expect(matchesBinding("Mod+K", cmdK, "mac")).toBe(true);
    expect(matchesBinding("Mod+K", ctrlK, "mac")).toBe(false);
    expect(matchesBinding("Mod+K", ctrlK, "other")).toBe(true);
    expect(matchesBinding("Mod+K", cmdK, "other")).toBe(false);
  });

  it("字母、数字按位置（code）认：Shift+1 打出 ! 还是 1", () => {
    expect(eventKey(press("!", "Digit1", { shiftKey: true }))).toBe("1");
    expect(matchesBinding("Shift+1", press("!", "Digit1", { shiftKey: true }), "other")).toBe(true);
    expect(eventKey(press("A", "KeyA", { shiftKey: true }))).toBe("A");
  });

  it("Mac 上 Alt+字母打出特殊字符也认成那个字母", () => {
    const altG = press("©", "KeyG", { altKey: true });
    expect(eventKey(altG)).toBe("G");
    expect(matchesBinding("Alt+G", altG, "mac")).toBe(true);
  });

  it("常用符号按位置认，按着 Shift 不变", () => {
    expect(eventKey(press("?", "Slash", { shiftKey: true }))).toBe("/");
    expect(eventKey(press("|", "Backslash", { shiftKey: true }))).toBe("\\");
    expect(eventKey(press("<", "Comma", { shiftKey: true }))).toBe(",");
    expect(eventKey(press(">", "Period", { shiftKey: true }))).toBe(".");
    expect(eventKey(press(":", "Semicolon", { shiftKey: true }))).toBe(";");
    expect(eventKey(press('"', "Quote", { shiftKey: true }))).toBe("'");
    expect(eventKey(press("{", "BracketLeft", { shiftKey: true }))).toBe("[");
    expect(eventKey(press("}", "BracketRight", { shiftKey: true }))).toBe("]");
    expect(eventKey(press("_", "Minus", { shiftKey: true }))).toBe("-");
    expect(eventKey(press("+", "Equal", { shiftKey: true }))).toBe("=");
    expect(eventKey(press("~", "Backquote", { shiftKey: true }))).toBe("`");
  });

  it("Enter、Esc、方向键、F 键按 key；别的照 key", () => {
    expect(eventKey(press("Escape", "Escape"))).toBe("Escape");
    expect(eventKey(press("ArrowUp", "ArrowUp"))).toBe("ArrowUp");
    expect(eventKey(press("F5", "F5"))).toBe("F5");
    expect(eventKey(press(" ", "Space"))).toBe("Space");
    expect(eventKey(press("Insert", "Insert"))).toBe("Insert");
    // 没有 code（比如有的虚拟键盘）：字母照 key 大写
    expect(eventKey(press("k", ""))).toBe("K");
  });
});

// ---------- 存的改动 ----------

function fakeHost(initial: string | null = null) {
  const data = new Map<string, string>();
  if (initial !== null) data.set(KEYBINDINGS_KEY, initial);
  let listener: ((key: string | null) => void) | null = null;
  const host: StorageHost = {
    storage: () => ({
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    }),
    onStorage: (l) => {
      listener = l;
    },
  };
  return {
    host,
    data,
    /** 别的标签页写了 localStorage。 */
    otherTab(value: string | null, key: string | null = KEYBINDINGS_KEY) {
      if (key !== null) {
        if (value === null) data.delete(key);
        else data.set(key, value);
      } else data.clear();
      listener?.(key);
    },
  };
}

describe("存在 localStorage 里的改动", () => {
  it("只存改过的；没改过的用默认", () => {
    const f = fakeHost(JSON.stringify({ "composer.focus": ["/"], "drawer.close": [] }));
    const s = createKeybindingStore(f.host, () => "other");
    const { bindings, overrides } = s.get();
    expect(overrides).toEqual({ "composer.focus": ["/"], "drawer.close": [] });
    expect(bindings["composer.focus"]).toEqual(["/"]);
    // 空数组是"不设键"
    expect(bindings["drawer.close"]).toEqual([]);
    expect(bindings["composer.send"]).toEqual(["Enter", "Mod+Enter", "Ctrl+Enter"]);
    expect(bindings["nav.inbox"]).toEqual([]);
  });

  it("存的时候和默认一样的不存，全是默认就删掉这一项", () => {
    const f = fakeHost();
    const s = createKeybindingStore(f.host, () => "other");
    s.set({ "nav.inbox": ["Alt+I"], "composer.send": ["Mod+Enter", "Enter"] });
    expect(JSON.parse(f.data.get(KEYBINDINGS_KEY)!)).toEqual({ "nav.inbox": ["Alt+I"] });
    s.set({ "nav.inbox": [] });
    // 跳转默认就没有键：空数组和默认一样
    expect(f.data.has(KEYBINDINGS_KEY)).toBe(false);
    s.set({ "drawer.close": [] });
    expect(JSON.parse(f.data.get(KEYBINDINGS_KEY)!)).toEqual({ "drawer.close": [] });
  });

  it("坏数据用默认键，不崩", () => {
    for (const raw of ["{坏", "[]", "null", "42", '"Enter"']) {
      const s = createKeybindingStore(fakeHost(raw).host, () => "other");
      expect(s.get().overrides).toEqual({});
      expect(s.get().bindings["composer.send"]).toEqual(["Enter", "Mod+Enter", "Ctrl+Enter"]);
    }
    // 某个动作的值不对：只那个动作用默认；不认识的动作不理
    expect(
      parseOverrides(JSON.stringify({ "composer.send": "Enter", "drawer.close": ["Hyper+X"], "nav.memory": [1], "nav.nope": ["A"], "nav.info": ["alt+i", "Alt+I"] })),
    ).toEqual({ "nav.info": ["Alt+I"] });
  });

  it("读不了 localStorage（隐私模式）：用默认，存不了也只在这一页生效", () => {
    const host: StorageHost = {
      storage: () => {
        throw new Error("SecurityError");
      },
      onStorage: () => {},
    };
    const s = createKeybindingStore(host, () => "other");
    expect(s.get().bindings["drawer.close"]).toEqual(["Escape"]);
    s.set({ "nav.inbox": ["Alt+I"] });
    expect(s.get().bindings["nav.inbox"]).toEqual(["Alt+I"]);
  });

  it("别的标签页改了：这一页跟着变、通知订阅的组件；别的键不理", () => {
    const f = fakeHost();
    const s = createKeybindingStore(f.host, () => "other");
    const cb = vi.fn();
    s.subscribe(cb);
    f.otherTab(JSON.stringify({ "sidebar.toggle": ["Ctrl+B"] }));
    expect(cb).toHaveBeenCalledTimes(1);
    expect(s.get().bindings["sidebar.toggle"]).toEqual(["Ctrl+B"]);
    f.otherTab("dark", "opendots-theme");
    expect(cb).toHaveBeenCalledTimes(1);
    // 整个 localStorage 清空（key 为 null）
    f.otherTab(null, null);
    expect(cb).toHaveBeenCalledTimes(2);
    expect(s.get().bindings["sidebar.toggle"]).toEqual([]);
  });

  it("存着的数据里一个键落在两个动作上：改过的动作先占，显示的和按下去触发的一样", () => {
    // 旧数据：Esc 挪给了设置，关闭抽屉没改过（还是默认的 Esc）
    const f = fakeHost(JSON.stringify({ "nav.settings": ["Escape"] }));
    const s = createKeybindingStore(f.host, () => "other");
    expect(s.get().overrides).toEqual({ "drawer.close": [], "nav.settings": ["Escape"] });
    expect(s.get().bindings["drawer.close"]).toEqual([]);
    const env: GlobalKeyEnv = { bindings: s.get().bindings, platform: "other", inEditable: false, dialogOpen: false, recording: false };
    expect(globalActionFor({ ...press("Escape", "Escape") }, env)).toBe("nav.settings");
    // 两个改过的动作都有 Alt+I：动作表里靠前的（收件箱）留着
    expect(pruneOverrides({ "nav.memory": ["Alt+I", "Alt+M"], "nav.inbox": ["Alt+I"] }, "other")).toEqual({ "nav.inbox": ["Alt+I"], "nav.memory": ["Alt+M"] });
    // 发送的默认键被占了：别处 Ctrl+Enter 就是 Mod+Enter，两个一起去掉；Mac 上只去掉 ⌃Enter
    expect(pruneOverrides({ "nav.inbox": ["Ctrl+Enter"] }, "other")).toEqual({ "composer.send": ["Enter"], "nav.inbox": ["Ctrl+Enter"] });
    expect(pruneOverrides({ "nav.inbox": ["Ctrl+Enter"] }, "mac")).toEqual({ "composer.send": ["Enter", "Mod+Enter"], "nav.inbox": ["Ctrl+Enter"] });
    // 没有重复时不动
    expect(pruneOverrides({}, "other")).toEqual({});
    expect(pruneOverrides({}, "mac")).toEqual({});
  });

  it("恢复默认看的是这个平台上实际的键，不管顺序", () => {
    expect(differsFromDefault({ "composer.send": ["Ctrl+Enter", "Enter"] }, "composer.send", "other")).toBe(false);
    expect(differsFromDefault({ "composer.send": ["Ctrl+Enter", "Enter"] }, "composer.send", "mac")).toBe(true);
    expect(differsFromDefault({ "composer.send": ["Enter"] }, "composer.send", "other")).toBe(true);
    expect(differsFromDefault({}, "composer.send", "other")).toBe(false);
    // 重复的键（按这个平台算）只留一个
    expect(pruneOverrides({ "nav.inbox": ["Alt+I", "alt+i"], "sidebar.toggle": ["Mod+B", "Ctrl+B"] }, "other")).toEqual({
      "nav.inbox": ["Alt+I"],
      "sidebar.toggle": ["Mod+B"],
    });
  });
});

// ---------- 录键的规则 ----------

describe("录键：能不能加", () => {
  const combo = (b: string, p: Platform = "other") => resolveBinding(b, p)!;

  it("a) 输入框的动作：不带 Ctrl、Alt、⌘ 会打出字的键不收", () => {
    for (const b of ["K", "Shift+K", "1", "/", "Space"]) {
      expect(checkCombo("composer.send", combo(b), {}, "other")).toEqual({ kind: "refused", reason: "这个键会打出字，不能在输入框里用" });
    }
    expect(checkCombo("composer.send", combo("Ctrl+K"), {}, "other").kind).toBe("ok");
    expect(checkCombo("composer.send", combo("Alt+Enter"), {}, "other").kind).toBe("ok");
  });

  it("b) 全局动作：Enter、空格、Tab、方向键、Home、End、翻页、退格、Delete 不带 Ctrl、Alt、Meta 不收", () => {
    for (const b of ["Enter", "Space", "Tab", "Shift+Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Backspace", "Delete", "Shift+Enter"]) {
      const r = checkCombo("nav.inbox", combo(b), {}, "other");
      expect(r.kind, b).toBe("refused");
    }
    expect(checkCombo("nav.inbox", combo("Enter"), {}, "other")).toEqual({ kind: "refused", reason: "这个键要用来操作网页，得和 Ctrl 或 Alt 一起按" });
    expect(checkCombo("nav.inbox", combo("Enter", "mac"), {}, "mac")).toEqual({ kind: "refused", reason: "这个键要用来操作网页，得和 ⌘、⌥ 或 ⌃ 一起按" });
    expect(checkCombo("nav.inbox", combo("Alt+ArrowUp"), {}, "other").kind).toBe("ok");
    // 全局动作可以用会打出字的键（只是在输入框里不触发）
    expect(checkCombo("nav.inbox", combo("G"), {}, "other").kind).toBe("ok");
    expect(checkCombo("nav.inbox", combo("F2"), {}, "other").kind).toBe("ok");
  });

  it("c) 浏览器自己用的组合不收（按平台换掉 Mod 再比）", () => {
    const reason = "浏览器自己用这个组合，网页收不到";
    for (const b of ["Ctrl+W", "Ctrl+T", "Ctrl+N", "Ctrl+Shift+N", "Ctrl+Shift+T", "Ctrl+Q", "Ctrl+Tab", "Ctrl+Shift+Tab", "Alt+F4"]) {
      expect(checkCombo("nav.inbox", combo(b), {}, "other"), b).toEqual({ kind: "refused", reason });
    }
    expect(checkCombo("nav.inbox", combo("Meta+W", "mac"), {}, "mac")).toEqual({ kind: "refused", reason });
    // Mac 上 Ctrl+W 不是浏览器的
    expect(checkCombo("nav.inbox", combo("Ctrl+W", "mac"), {}, "mac").kind).toBe("ok");
    expect(BROWSER_COMBOS).toContain("Mod+Shift+T");
  });

  it("d) 已经给了别的动作：说是哪个", () => {
    expect(checkCombo("nav.inbox", combo("Escape"), {}, "other")).toEqual({ kind: "conflict", otherId: "drawer.close" });
    // Ctrl+Enter 在这个平台上就是 Mod+Enter
    expect(checkCombo("nav.inbox", combo("Ctrl+Enter"), {}, "other")).toEqual({ kind: "conflict", otherId: "composer.send" });
    // Mac 上 ⌃Enter 也是发送的默认键（D-276 时就发）；Meta+Enter 在别处不是
    expect(checkCombo("nav.inbox", combo("Ctrl+Enter", "mac"), {}, "mac")).toEqual({ kind: "conflict", otherId: "composer.send" });
    expect(checkCombo("nav.inbox", combo("Meta+Enter"), {}, "other").kind).toBe("ok");
    expect(checkCombo("nav.memory", combo("Alt+I"), { "nav.inbox": ["Alt+I"] }, "other")).toEqual({ kind: "conflict", otherId: "nav.inbox" });
  });

  it("e) 这一行已经有的：不理", () => {
    expect(checkCombo("composer.send", combo("Ctrl+Enter"), {}, "other")).toEqual({ kind: "same" });
    expect(checkCombo("drawer.close", combo("Escape"), {}, "other")).toEqual({ kind: "same" });
  });
});

describe("录键：设置页的一步步", () => {
  const P: Platform = "other";
  function run(events: RecorderEvent[], overrides: Overrides = {}): { state: RecorderState; overrides: Overrides } {
    let r = { state: RECORDER_IDLE, overrides };
    for (const ev of events) r = recorderStep(r.state, ev, r.overrides, P);
    return r;
  }
  const keyOf = (key: string, code: string, over: Partial<KeyInput> = {}): RecorderEvent => ({ type: "key", input: press(key, code, over) });

  it("录一个键：只按修饰键接着等，按下组合就加上、停下来", () => {
    const r1 = run([{ type: "start", id: "nav.inbox" }, keyOf("Alt", "AltLeft", { altKey: true })]);
    expect(r1.state.recording).toBe("nav.inbox");
    const r2 = recorderStep(r1.state, keyOf("i", "KeyI", { altKey: true }), r1.overrides, P);
    expect(r2.state).toEqual(RECORDER_IDLE);
    expect(r2.overrides).toEqual({ "nav.inbox": ["Alt+I"] });
    expect(resolveBindings(r2.overrides)["nav.inbox"]).toEqual(["Alt+I"]);
  });

  it("存的是实际按的修饰键，不是 Mod", () => {
    const r = run([{ type: "start", id: "sidebar.toggle" }, keyOf("b", "KeyB", { ctrlKey: true })]);
    expect(r.overrides).toEqual({ "sidebar.toggle": ["Ctrl+B"] });
  });

  it("输入法组词时不录", () => {
    const r = run([{ type: "start", id: "nav.inbox" }, keyOf("Process", "KeyI", { altKey: true, isComposing: true })]);
    expect(r.state.recording).toBe("nav.inbox");
    expect(r.overrides).toEqual({});
  });

  it("不收的键：写原因、接着录；再按一个能用的就加上", () => {
    const r1 = run([{ type: "start", id: "composer.send" }, keyOf("k", "KeyK")]);
    expect(r1.state).toEqual({ recording: "composer.send", refused: "这个键会打出字，不能在输入框里用", conflict: null });
    expect(r1.overrides).toEqual({});
    const r2 = recorderStep(r1.state, keyOf("Enter", "Enter", { altKey: true }), r1.overrides, P);
    expect(r2.state).toEqual(RECORDER_IDLE);
    expect(r2.overrides).toEqual({ "composer.send": ["Enter", "Mod+Enter", "Alt+Enter"] });
  });

  it("Esc 也能录：已经给了关闭抽屉，问要不要改用在这里；改用后关闭抽屉没有键了", () => {
    const r1 = run([{ type: "start", id: "nav.inbox" }, keyOf("Escape", "Escape")]);
    expect(r1.state).toEqual({ recording: null, refused: null, conflict: { kind: "add", id: "nav.inbox", binding: "Escape", otherId: "drawer.close" } });
    expect(r1.overrides).toEqual({});
    const r2 = recorderStep(r1.state, { type: "moveHere" }, r1.overrides, P);
    expect(r2.state).toEqual(RECORDER_IDLE);
    expect(r2.overrides).toEqual({ "drawer.close": [], "nav.inbox": ["Escape"] });
  });

  it("冲突时点取消：什么都不改", () => {
    const r = run([{ type: "start", id: "nav.inbox" }, keyOf("Escape", "Escape"), { type: "keepThere" }]);
    expect(r.state).toEqual(RECORDER_IDLE);
    expect(r.overrides).toEqual({});
  });

  it("冲突的键在别处存的是 Mod 写法：改用在这里也能从那边去掉", () => {
    const r = run([{ type: "start", id: "nav.inbox" }, keyOf("Enter", "Enter", { ctrlKey: true }), { type: "moveHere" }]);
    expect(r.overrides).toEqual({ "composer.send": ["Enter"], "nav.inbox": ["Ctrl+Enter"] });
  });

  it("冲突的提示出来以后焦点移走（取消录键）不会把提示冲掉", () => {
    const r = run([{ type: "start", id: "nav.inbox" }, keyOf("Escape", "Escape"), { type: "cancel" }]);
    expect(r.state.conflict).toEqual({ kind: "add", id: "nav.inbox", binding: "Escape", otherId: "drawer.close" });
  });

  it("这一行已经有的键：不理，停下来", () => {
    const r = run([{ type: "start", id: "drawer.close" }, keyOf("Escape", "Escape")]);
    expect(r.state).toEqual(RECORDER_IDLE);
    expect(r.overrides).toEqual({});
  });

  it("点取消、焦点移走：停下来，不加", () => {
    const r = run([{ type: "start", id: "nav.inbox" }, { type: "cancel" }, keyOf("i", "KeyI", { altKey: true })]);
    expect(r.state).toEqual(RECORDER_IDLE);
    expect(r.overrides).toEqual({});
  });

  it("单按 Tab、Shift+Tab 不录（照常移走焦点），Ctrl+Tab 这类照录", () => {
    expect(capturesKey(press("Tab", "Tab"))).toBe(false);
    expect(capturesKey(press("Tab", "Tab", { shiftKey: true }))).toBe(false);
    expect(capturesKey(press("Tab", "Tab", { altKey: true }))).toBe(true);
    expect(capturesKey(press("Escape", "Escape"))).toBe(true);
  });

  it("去掉一个键：去掉最后一个就是不设键；和默认一样时不存", () => {
    const r1 = run([{ type: "remove", id: "drawer.close", binding: "Escape" }]);
    expect(r1.overrides).toEqual({ "drawer.close": [] });
    const r2 = run([{ type: "remove", id: "composer.send", binding: "Mod+Enter" }]);
    expect(r2.overrides).toEqual({ "composer.send": ["Enter"] });
    // 去掉再录回来：和默认一样了，不再算改过
    const r3 = run([{ type: "start", id: "composer.send" }, keyOf("Enter", "Enter", { ctrlKey: true })], r2.overrides);
    expect(r3.overrides).toEqual({});
  });

  /** 每个键（按这个平台算）最多在一个动作上。 */
  function owners(overrides: Overrides, platform: Platform = P): Map<string, ActionId[]> {
    const m = new Map<string, ActionId[]>();
    const all = resolveBindings(overrides);
    for (const a of KEY_ACTIONS) {
      for (const id of new Set(all[a.id].map((b) => bindingId(b, platform)!))) m.set(id, [...(m.get(id) ?? []), a.id]);
    }
    return m;
  }

  it("一行恢复默认时默认键已经挪给了别的动作：停下来问，取消不改，改用在这里从那边去掉", () => {
    // Esc 改用在设置上，关闭抽屉没键了
    const moved = run([{ type: "start", id: "nav.settings" }, keyOf("Escape", "Escape"), { type: "moveHere" }]);
    expect(moved.overrides).toEqual({ "drawer.close": [], "nav.settings": ["Escape"] });
    // 关闭抽屉恢复默认：不悄悄把 Esc 放回去（那样两个动作都是 Esc，设置那个按了没反应）
    const r1 = recorderStep(moved.state, { type: "reset", id: "drawer.close" }, moved.overrides, P);
    expect(r1.overrides).toBe(moved.overrides);
    expect(r1.state).toEqual({ recording: null, refused: null, conflict: { kind: "reset", id: "drawer.close", taken: [{ binding: "Escape", otherId: "nav.settings" }] } });
    // 取消：什么都不改
    const kept = recorderStep(r1.state, { type: "keepThere" }, r1.overrides, P);
    expect(kept.state).toEqual(RECORDER_IDLE);
    expect(kept.overrides).toBe(moved.overrides);
    // 改用在这里：设置没键了，关闭抽屉回到 Esc，Esc 只在一个动作上
    const r2 = recorderStep(r1.state, { type: "moveHere" }, r1.overrides, P);
    expect(r2.state).toEqual(RECORDER_IDLE);
    expect(r2.overrides).toEqual({});
    expect(owners(r2.overrides).get("Escape")).toEqual(["drawer.close"]);
  });

  it("发送消息的 Ctrl+Enter 挪走以后恢复默认：同样先问（别处 Mod+Enter 和 Ctrl+Enter 只问一次）", () => {
    const moved = run([{ type: "start", id: "nav.inbox" }, keyOf("Enter", "Enter", { ctrlKey: true }), { type: "moveHere" }]);
    expect(moved.overrides).toEqual({ "composer.send": ["Enter"], "nav.inbox": ["Ctrl+Enter"] });
    const r1 = recorderStep(moved.state, { type: "reset", id: "composer.send" }, moved.overrides, P);
    expect(r1.state.conflict).toEqual({ kind: "reset", id: "composer.send", taken: [{ binding: "Mod+Enter", otherId: "nav.inbox" }] });
    const r2 = recorderStep(r1.state, { type: "moveHere" }, r1.overrides, P);
    expect(r2.overrides).toEqual({});
    expect(owners(r2.overrides).get("Ctrl+Enter")).toEqual(["composer.send"]);
    // Mac 上：⌃Enter 挪走以后恢复默认，问的是 ⌃Enter
    let m = { state: RECORDER_IDLE, overrides: {} as Overrides };
    for (const ev of [{ type: "start", id: "nav.inbox" }, keyOf("Enter", "Enter", { ctrlKey: true }), { type: "moveHere" }, { type: "reset", id: "composer.send" }] as RecorderEvent[]) {
      m = recorderStep(m.state, ev, m.overrides, "mac");
    }
    expect(m.state.conflict).toEqual({ kind: "reset", id: "composer.send", taken: [{ binding: "Ctrl+Enter", otherId: "nav.inbox" }] });
    expect(m.overrides).toEqual({ "composer.send": ["Enter", "Mod+Enter"], "nav.inbox": ["Ctrl+Enter"] });
  });

  it("怎么点都不会让一个键落在两个动作上", () => {
    const steps: RecorderEvent[][] = [
      [{ type: "start", id: "nav.settings" }, keyOf("Escape", "Escape"), { type: "moveHere" }, { type: "reset", id: "drawer.close" }],
      [{ type: "start", id: "nav.settings" }, keyOf("Escape", "Escape"), { type: "moveHere" }, { type: "reset", id: "drawer.close" }, { type: "keepThere" }],
      [{ type: "start", id: "nav.settings" }, keyOf("Escape", "Escape"), { type: "moveHere" }, { type: "reset", id: "drawer.close" }, { type: "moveHere" }, { type: "start", id: "nav.memory" }, keyOf("Escape", "Escape"), { type: "moveHere" }],
      [{ type: "start", id: "nav.inbox" }, keyOf("Enter", "Enter", { ctrlKey: true }), { type: "moveHere" }, { type: "reset", id: "composer.send" }, { type: "remove", id: "nav.inbox", binding: "Ctrl+Enter" }],
    ];
    for (const evs of steps) {
      const r = run(evs);
      for (const [key, ids] of owners(r.overrides)) expect(ids.length, `${key}：${ids.join("、")}`).toBe(1);
    }
  });

  it("一行恢复默认、全部恢复默认", () => {
    const start: Overrides = { "drawer.close": [], "nav.inbox": ["Alt+I"], "composer.send": ["Mod+Enter"] };
    expect(run([{ type: "reset", id: "drawer.close" }], start).overrides).toEqual({ "nav.inbox": ["Alt+I"], "composer.send": ["Mod+Enter"] });
    expect(run([{ type: "resetAll" }], start).overrides).toEqual({});
  });
});

// ---------- 全局动作 ----------

describe("全局动作什么时候响应", () => {
  const env = (over: Partial<GlobalKeyEnv> = {}, overrides: Overrides = {}): GlobalKeyEnv => ({
    bindings: resolveBindings(overrides),
    platform: "other",
    inEditable: false,
    dialogOpen: false,
    recording: false,
    ...over,
  });
  const ev = (key: string, code: string, over: Partial<GlobalKeyInput> = {}): GlobalKeyInput => ({ ...press(key, code), ...over });
  const custom: Overrides = { "nav.inbox": ["G"], "composer.focus": ["/"], "nav.memory": ["Ctrl+Shift+M"], "sidebar.toggle": ["F2"] };

  it("默认：Esc 是关闭抽屉，别的都没键", () => {
    expect(globalActionFor(ev("Escape", "Escape"), env())).toBe("drawer.close");
    expect(globalActionFor(ev("g", "KeyG"), env())).toBeNull();
    // 发送消息是输入框的，不在全局里
    expect(globalActionFor(ev("Enter", "Enter"), env())).toBeNull();
  });

  it("改过的键", () => {
    expect(globalActionFor(ev("g", "KeyG"), env({}, custom))).toBe("nav.inbox");
    expect(globalActionFor(ev("M", "KeyM", { ctrlKey: true, shiftKey: true }), env({}, custom))).toBe("nav.memory");
    expect(globalActionFor(ev("F2", "F2"), env({}, custom))).toBe("sidebar.toggle");
    // 修饰键不对不算
    expect(globalActionFor(ev("G", "KeyG", { shiftKey: true }), env({}, custom))).toBeNull();
  });

  it("焦点在输入框里：会打出字的键不触发；带 Ctrl 的、Esc、F 键照样触发", () => {
    const typing = env({ inEditable: true }, custom);
    expect(globalActionFor(ev("g", "KeyG"), typing)).toBeNull();
    expect(globalActionFor(ev("/", "Slash"), typing)).toBeNull();
    expect(globalActionFor(ev("M", "KeyM", { ctrlKey: true, shiftKey: true }), typing)).toBe("nav.memory");
    expect(globalActionFor(ev("Escape", "Escape"), typing)).toBe("drawer.close");
    expect(globalActionFor(ev("F2", "F2"), typing)).toBe("sidebar.toggle");
    // Shift 加字母也是打字
    const shifted = env({ inEditable: true }, { "nav.inbox": ["Shift+G"] });
    expect(globalActionFor(ev("G", "KeyG", { shiftKey: true }), shifted)).toBeNull();
  });

  it("开着确认框、设置页在录键、别人已经处理过：都不触发", () => {
    expect(globalActionFor(ev("Escape", "Escape"), env({ dialogOpen: true }))).toBeNull();
    expect(globalActionFor(ev("Escape", "Escape"), env({ recording: true }))).toBeNull();
    // 菜单自己的 Esc 先处理（preventDefault）
    expect(globalActionFor(ev("Escape", "Escape", { defaultPrevented: true }), env())).toBeNull();
  });

  it("输入法组词、按住不放的重复不触发", () => {
    expect(globalActionFor(ev("Escape", "Escape", { isComposing: true }), env())).toBeNull();
    expect(globalActionFor(ev("Process", "KeyG", { keyCode: 229 }), env({}, custom))).toBeNull();
    expect(globalActionFor(ev("Escape", "Escape", { repeat: true }), env())).toBeNull();
  });

  it("关闭抽屉的键改了：Esc 不再关", () => {
    const e = env({}, { "drawer.close": ["Ctrl+Shift+X"] });
    expect(globalActionFor(ev("Escape", "Escape"), e)).toBeNull();
    expect(globalActionFor(ev("X", "KeyX", { ctrlKey: true, shiftKey: true }), e)).toBe("drawer.close");
  });

  it("哪些算能打字的地方", () => {
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableTarget({ tagName: "textarea" })).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: "BUTTON", isContentEditable: false })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });

  it("录键的开关可以叠，结束两次无害", () => {
    expect(isRecording()).toBe(false);
    const end1 = beginRecording();
    const end2 = beginRecording();
    end1();
    end1();
    expect(isRecording()).toBe(true);
    end2();
    expect(isRecording()).toBe(false);
  });
});

describe("动作表", () => {
  it("分三组，编号不重复，默认键照 D-278", () => {
    const ids = KEY_ACTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    const by = (g: string) => KEY_ACTIONS.filter((a) => a.group === g).map((a) => a.id);
    expect(by("composer")).toEqual(["composer.send", "composer.focus"]);
    expect(by("ui")).toEqual(["drawer.close", "sidebar.toggle"]);
    expect(by("nav")).toEqual(["nav.newDot", "nav.hierarchy", "nav.workOrders", "nav.agents", "nav.inbox", "nav.info", "nav.memory", "nav.settings"]);
    const defaults = Object.fromEntries(KEY_ACTIONS.map((a) => [a.id, a.defaults]));
    // 发送：Enter 和 Ctrl/⌘+Enter（Mac 上 ⌘Enter、⌃Enter 都是，D-276 时就都发）
    expect(defaults).toMatchObject({ "composer.send": ["Enter", "Mod+Enter", "Ctrl+Enter"], "drawer.close": ["Escape"], "composer.focus": [], "sidebar.toggle": [] });
    expect(KEY_ACTIONS.filter((a) => a.group === "nav").every((a) => a.defaults.length === 0 && a.scope === "global")).toBe(true);
    expect(KEY_ACTIONS.find((a) => a.id === "composer.send")?.scope).toBe("composer");
    const labels: Partial<Record<ActionId, string>> = Object.fromEntries(KEY_ACTIONS.map((a) => [a.id, a.label]));
    expect(labels).toMatchObject({ "composer.send": "发送消息", "drawer.close": "关闭抽屉", "sidebar.toggle": "收起/展开侧栏", "nav.newDot": "新建 Dot", "nav.info": "信息搜集" });
  });
});
