// Sidebar.tsx — left navigation panel
//
// Active state uses the shared selection and focus tokens.
// No icons in colored circles — hairline separator list rows only.

import { Brand, mainNavItems } from "draft-shared-ui";
import { memo, type ReactNode } from "react";
import type { View } from "../types";

interface SidebarProps {
  activeView: View;
  onNavigate: (view: View) => void;
  onOpenFeedback: () => void;
  /** Channels and chats, between the main entries and Settings. */
  children?: ReactNode;
}

export const Sidebar = memo(function Sidebar({ activeView, onNavigate, onOpenFeedback, children }: SidebarProps) {
  // Desktop is always wide enough for the room list, so it needs no Rooms entry.
  const items = mainNavItems().filter((item) => item.id !== "rooms");
  const entry = (item: (typeof items)[number]) => {
    const isActive = item.id === activeView;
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
      <ul className="sidebar__nav">{items.filter((item) => item.id !== "settings").map(entry)}</ul>
      {children}
      <ul className="sidebar__nav sidebar__nav--bottom">{items.filter((item) => item.id === "settings").map(entry)}</ul>

      <div className="sidebar__footer">
        <button className="sidebar__feedback" onClick={onOpenFeedback}>
          Questions & Feedback
        </button>
      </div>
    </nav>
  );
});
