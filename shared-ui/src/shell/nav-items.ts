export type MainNavId = "home" | "rooms" | "context" | "sessions" | "activity" | "routines" | "connections" | "settings";

export interface MainNavItem {
  id: MainNavId;
  label: string;
}

const MAIN_NAV: MainNavItem[] = [
  { id: "home", label: "Home" },
  { id: "rooms", label: "Rooms" },
  { id: "sessions", label: "Sessions" },
  { id: "routines", label: "Routines" },
  { id: "context", label: "Context" },
  { id: "connections", label: "Connections" },
  { id: "settings", label: "Settings" },
];

/** The root entries in display order, for web and desktop. Activity opens from Home, so it is not one. */
export function mainNavItems(): MainNavItem[] {
  return MAIN_NAV;
}
