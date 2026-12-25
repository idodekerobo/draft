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
  /** Channels and chats, between the main entries and the footer. */
  children?: ReactNode;
}

export const Sidebar = memo(function Sidebar({ activeView, onNavigate, onOpenFeedback, children }: SidebarProps) {
  // Desktop is always wide enough for the room list, so it needs no Rooms entry.
  const items = mainNavItems().filter((item) => item.id !== "rooms" && item.id !== "settings");
  const entry = (item: (typeof items)[number]) => {
    const isActive = item.id === activeView || (item.id === "home" && activeView === "activity");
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
      <ul className="sidebar__nav">{items.map(entry)}</ul>
      {children}
      <div className="sidebar__footer">
        <button className="sidebar__feedback" onClick={onOpenFeedback}>
          Questions & Feedback
        </button>
        <button type="button" className="sidebar__settings" aria-label="Settings" title="Settings" aria-current={activeView === "settings" ? "page" : undefined} onClick={() => onNavigate("settings")}>
          <SettingsIcon />
        </button>
      </div>
    </nav>
  );
});
