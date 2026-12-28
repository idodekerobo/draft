// Sidebar.tsx — left navigation panel
//
// Active state uses the shared selection and focus tokens.
// No icons in colored circles — hairline separator list rows only.

import { Brand, SettingsIcon, mainNavItems } from "draft-shared-ui";
import { memo, type ReactNode } from "react";
import type { View } from "../types";

interface SidebarProps {
  activeView: View;
  onNavigate: (view: View) => void;
  onOpenFeedback: () => void;
  /** Channels and chats, directly below Home. */
  children?: ReactNode;
}

export const Sidebar = memo(function Sidebar({ activeView, onNavigate, onOpenFeedback, children }: SidebarProps) {
  const items = mainNavItems();
  const entry = (item: (typeof items)[number]) => {
    const isActive = item.id === activeView || (item.id === "home" && (activeView === "activity" || activeView === "sessions"));
    return (
      <li key={item.id}>
        <button type="button" className={`ui-shell__link sidebar__item${isActive ? " sidebar__item--active" : ""}`} aria-current={isActive ? "page" : undefined} onClick={() => onNavigate(item.id)}>
          {item.label}
        </button>
      </li>
    );
  };
  return (
    <nav className="sidebar" aria-label="Main">
      <div className="sidebar__brand"><Brand /></div>
      <div className="sidebar__work">
        <ul className="sidebar__nav">{items.filter((item) => item.id === "home").map(entry)}</ul>
        {children}
        <ul className="sidebar__nav">{items.filter((item) => item.id === "routines" || item.id === "context").map(entry)}</ul>
      </div>
      <div className="sidebar__footer">
        <button className="sidebar__feedback" onClick={onOpenFeedback}>
          Questions & Feedback
        </button>
        <button type="button" className="sidebar__settings" aria-label="Settings" title="Settings" aria-current={activeView === "settings" ? "page" : activeView === "connections" ? "location" : undefined} onClick={() => onNavigate("settings")}>
          <SettingsIcon />
        </button>
      </div>
    </nav>
  );
});
