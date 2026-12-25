"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo } from "react";
import { Brand, RoomsProvider, RoomsSidebar, SettingsIcon, mainNavItems, useQuery } from "draft-shared-ui";
import { roomsApi } from "@/lib/rooms-api";
import { apiFetch } from "@/lib/api";
import { contextQueryOptions } from "@/lib/queries";
import { useWorkspace } from "@/lib/workspace";

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { identity, workspaceId, seenContextVersion } = useWorkspace();
  const { data: snapshot } = useQuery(contextQueryOptions(workspaceId, apiFetch));
  const navItems = mainNavItems().map((item) => ({ ...item, href: `/${item.id}` }));
  const api = useMemo(() => roomsApi(workspaceId), [workspaceId]);
  const [, section, sectionId] = pathname.split("/");
  const hasUnseenContext = snapshot != null && seenContextVersion !== null && snapshot.versionNumber > seenContextVersion;
  useEffect(() => {
    const section = pathname.split("/")[1];
    if (["rooms", "sessions", "routines", "activity", "context", "connections"].includes(section)) {
      try { sessionStorage.setItem(`draft.section.${workspaceId}.${section}`, pathname + window.location.search); } catch {}
    }
  }, [pathname, workspaceId]);

  function openSection(section: string) {
    try {
      const saved = sessionStorage.getItem(`draft.section.${workspaceId}.${section}`);
      if (saved?.startsWith(`/${section}`)) { router.push(saved); return; }
    } catch {}
    router.push(`/${section}`);
  }
  function navLink(item: (typeof navItems)[number]) {
    const active = pathname.startsWith(item.href) || (item.id === "home" && pathname.startsWith("/activity"));
    return (
      <li key={item.href} className={item.id === "rooms" || item.id === "settings" ? "ui-shell__narrow-only" : undefined}>
        <Link className={`ui-shell__link${active ? " ui-shell__link--active" : ""}`} href={item.href} onClick={(event) => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) { event.preventDefault(); openSection(item.id); } }} aria-current={active ? "page" : undefined}>
          {item.label}
          {item.href === "/context" && hasUnseenContext && !active && (
            <span className="ui-shell__unseen" role="img" aria-label="New context" />
          )}
        </Link>
      </li>
    );
  }
  return (
    <RoomsProvider api={api} workspaceId={workspaceId} viewerId={identity.id}>
      <div className="ui-shell">
        <nav className="ui-shell__nav" aria-label="Main">
          <Link className="ui-wordmark" href="/"><Brand /></Link>
          <ul>{navItems.map(navLink)}</ul>
          <RoomsSidebar selectedId={section === "rooms" ? sectionId ?? null : null} onSelect={(roomId) => router.push(`/rooms/${roomId}`)} />
          <div className="ui-shell__footer">
            <span className="ui-shell__email" title={identity.email}>{identity.email}</span>
            <Link className="ui-shell__settings" href="/settings" aria-label="Settings" title="Settings" aria-current={section === "settings" ? "page" : undefined}><SettingsIcon /></Link>
          </div>
        </nav>
        <main className="ui-shell__main">{children}</main>
      </div>
    </RoomsProvider>
  );
}
