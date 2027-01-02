import type { ReactNode } from "react";
import { Brand } from "../Brand";
import { RoomNav } from "../rooms/RoomNav";
import { SettingsIcon } from "./SettingsIcon";
import { mainNavItems, type MainNavItem } from "./nav-items";

interface SidebarLink {
  id: MainNavItem["id"];
  className: string;
  "aria-current"?: "page" | "location";
  "aria-label"?: string;
  title?: string;
  children: ReactNode;
}

export function MainSidebar({ activeView, renderLink, rooms, brand, footer, hasUnseenContext }: {
  activeView?: string;
  renderLink: (link: SidebarLink) => ReactNode;
  rooms?: ReactNode;
  brand?: ReactNode;
  footer?: ReactNode;
  hasUnseenContext?: boolean;
}) {
  const settingsCurrent = activeView === "settings" ? "page" : activeView === "connections" || activeView === "cloud-environment" ? "location" : undefined;
  return (
    <nav className="ui-shell__nav" aria-label="Main">
      <div className="ui-wordmark">{brand ?? <Brand />}</div>
      <ul className="ui-shell__items">
        {mainNavItems().map(({ id, label }) => {
          const active = id === activeView || (id === "home" && activeView === "activity") || (id === "settings" && settingsCurrent !== undefined);
          const link = renderLink({
            id,
            className: `ui-shell__link${active ? " ui-shell__link--active" : ""}`,
            "aria-current": id === "settings" ? settingsCurrent : active ? "page" : undefined,
            children: <>{label}{id === "context" && hasUnseenContext && !active && <span className="ui-shell__unseen" role="img" aria-label="New context" />}</>,
          });
          if (id === "rooms") {
            return (
              <li key={id}>
                <div className="ui-shell__wide-only">{rooms === undefined ? <RoomNav /> : rooms}</div>
                <div className="ui-shell__narrow-only">{link}</div>
              </li>
            );
          }
          return <li key={id} className={id === "settings" ? "ui-shell__narrow-only" : undefined}>{link}</li>;
        })}
      </ul>
      <div className="ui-shell__footer">
        {footer}
        {renderLink({
          id: "settings",
          className: "ui-shell__settings",
          "aria-label": "Settings",
          "aria-current": settingsCurrent,
          title: "Settings",
          children: <SettingsIcon />,
        })}
      </div>
    </nav>
  );
}
