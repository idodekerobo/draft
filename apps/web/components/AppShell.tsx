"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";
import { Brand, mainNavItems, useQuery } from "draft-shared-ui";
import { apiFetch } from "@/lib/api";
import { contextQueryOptions } from "@/lib/queries";
import { useWorkspace } from "@/lib/workspace";

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { identity, workspaceId, seenContextVersion } = useWorkspace();
  const { data: snapshot } = useQuery(contextQueryOptions(workspaceId, apiFetch));
  const navItems = mainNavItems().map((item) => ({ ...item, href: `/${item.id}` }));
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
  return (
    <div className="ui-shell">
      <nav className="ui-shell__nav" aria-label="Main">
        <Link className="ui-wordmark" href="/"><Brand /></Link>
        <ul>
          {navItems.map((item) => {
            const active = pathname.startsWith(item.href);
            return (
              <li key={item.href}>
                <Link className={`ui-shell__link${active ? " ui-shell__link--active" : ""}`} href={item.href} onClick={(event) => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) { event.preventDefault(); openSection(item.id); } }} aria-current={active ? "page" : undefined}>
                  {item.label}
                  {item.href === "/context" && hasUnseenContext && !active && (
                    <span className="ui-shell__unseen" role="img" aria-label="New context" />
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
        <span className="ui-shell__footer" title={identity.email}>{identity.email}</span>
      </nav>
      <main className="ui-shell__main">{children}</main>
    </div>
  );
}
