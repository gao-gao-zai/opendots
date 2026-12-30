// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "../../components/icons.tsx";
import { t } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { categories, searchSettings, tabs, type SettingHit, type SettingsTab } from "./settingsCatalog.ts";

export function SettingsNav({ tab, choose }: { tab: SettingsTab; choose: (hit: SettingHit) => void }) {
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState(0);
  const [expanded, expand] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const uid = useId();
  const searching = !!query.trim();
  const hits = useMemo(() => query.trim() ? searchSettings(query) : [], [query]);
  const group = categories.find(g => g.tabs.includes(tab))!;
  const reset = () => { setQuery(""); setPos(0); expand(false); };
  useEffect(reset, [tab]);
  useEffect(() => {
    const box = list.current;
    const row = box?.children[pos];
    if (!box || !row) return;
    const item = row.getBoundingClientRect();
    const area = box.getBoundingClientRect();
    if (item.top < area.top) box.scrollTop += item.top - area.top;
    else if (item.bottom > area.bottom) box.scrollTop += item.bottom - area.bottom;
  }, [pos, query]);
  function select(hit: SettingHit) {
    reset();
    choose(hit);
  }
  return <nav className="subnav" aria-label={t.settings.sections}>
    <div className="set-nav-controls">
      <div className="set-search">
        <Icon name="search" size="sm" />
        <input ref={input} type="search" role="combobox" aria-label="搜索设置" placeholder="搜索设置" autoComplete="off" spellCheck={false}
          maxLength={128} value={query} aria-autocomplete="list" aria-expanded={searching}
          aria-controls={searching ? uid : undefined} aria-activedescendant={hits[pos] ? uid + "-" + pos : undefined}
          onChange={e => { setQuery(e.target.value); setPos(0); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || !searching) return;
            if (e.key === "Escape") reset();
            else if (hits.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              setPos(i => (i + (e.key === "ArrowDown" ? 1 : -1) + hits.length) % hits.length);
            } else if (e.key === "Enter" && hits[pos]) select(hits[pos]);
            else return;
            e.preventDefault();
            e.stopPropagation();
          }} />
        {query && <button type="button" className="set-search-clear" aria-label="清空搜索" onClick={() => { reset(); input.current?.focus(); }}><Icon name="x" size="sm" /></button>}
      </div>
      {!searching && <button className="set-nav-toggle" type="button" aria-expanded={expanded} aria-controls={uid + "-groups"}
        onClick={() => expand(!expanded)}>{tabs[tab].label}<Icon name="chevDown" size="sm" /></button>}
    </div>
    {searching ? <>
      <span className="set-search-count" role="status">{hits.length ? hits.length + " 个结果" : "没有找到设置，试试更短的关键词"}</span>
      <div ref={list} className="set-matches" role="listbox" aria-label="匹配的设置" id={uid}>
        {hits.map((h, i) => <div role="option" key={i} id={uid + "-" + i} aria-selected={pos === i}
          onMouseDown={e => e.preventDefault()} onClick={() => select(h)}>
          <span>{h.label}</span><small>{h.trail}</small>
        </div>)}
      </div>
    </> : <div className={"set-groups" + (expanded ? " is-expanded" : "")} id={uid + "-groups"} key={group.label}>
      {categories.map(c => <details key={c.label} open={group === c}>
        <summary><Icon name={c.icon} size="sm" />{c.label}<Icon name="chevRight" size="xs" /></summary>
        {c.tabs.map(id => <a key={id} href={links.settings(id)} className={tab === id ? "is-active" : undefined}
          aria-current={tab === id ? "page" : undefined} onClick={() => expand(false)}>{tabs[id].label}</a>)}
      </details>)}
    </div>}
  </nav>;
}
