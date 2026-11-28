import type { KeyboardEvent, ReactNode } from 'react';
import { IconShelf, IconUser } from './Icons';

export type TabKey = 'shelf' | 'mine';

interface TabDef {
  key: TabKey;
  label: string;
  icon: ReactNode;
}

/** 掌阅 8.8.1 的底部通栏是「书架 / 书城 / 发现 / 我的」，这里只保留本地可用的两项 */
const TABS: TabDef[] = [
  { key: 'shelf', label: '书架', icon: <IconShelf /> },
  { key: 'mine', label: '我的', icon: <IconUser /> },
];

interface TabBarProps {
  active: TabKey;
  onChange: (key: TabKey) => void;
}

export function TabBar({ active, onChange }: TabBarProps) {
  // WAI-ARIA tablist：左右方向键在页签间移动焦点，Home/End 跳到首尾
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (index + 1) % TABS.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TABS.length - 1;
    else return;
    e.preventDefault();
    const key = TABS[next].key;
    onChange(key);
    const target = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next];
    target?.focus();
  };

  return (
    <nav className="tabbar" role="tablist" aria-label="主导航">
      {TABS.map((t, i) => {
        const selected = active === t.key;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`tab-${t.key}`}
            aria-controls="app-main"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className={`tabbar__item${selected ? ' active' : ''}`}
            onClick={() => onChange(t.key)}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            <i aria-hidden="true">{t.icon}</i>
            <span>{t.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
