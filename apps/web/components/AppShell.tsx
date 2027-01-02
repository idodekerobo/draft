"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo } from "react";
import { Brand, MainSidebar, RoomsProvider, RoomsSidebar, useQuery } from "draft-shared-ui";
import { roomsApi } from "@/lib/rooms-api";
import { apiFetch } from "@/lib/api";
import { contextQueryOptions } from "@/lib/queries";
import { useWorkspace } from "@/lib/workspace";

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { identity, workspaceId, seenContextVersion } = useWorkspace();
  const { data: snapshot } = useQuery(contextQueryOptions(workspaceId, apiFetch));
  const api = useMemo(() => roomsApi(workspaceId), [workspaceId]);
  const [, section, sectionId] = pathname.split("/");
  const hasUnseenContext = snapshot != null && seenContextVersion !== null && snapshot.versionNumber > seenContextVersion;
  useEffect(() => {
    const section = pathname.split("/")[1];
    if (["rooms", "sessions", "routines", "activity", "context", "connections", "cloud-environment"].includes(section)) {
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
    <RoomsProvider api={api} workspaceId={workspaceId} viewerId={identity.id}>
      <div className="ui-shell">
        <MainSidebar
          activeView={section}
          brand={<Link href="/" aria-label="Draft home"><Brand /></Link>}
          hasUnseenContext={hasUnseenContext}
          renderLink={({ id, ...props }) => (
            <Link {...props} href={`/${id}`} onClick={(event) => {
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
                event.preventDefault();
                openSection(id);
              }
            }} />
          )}
          rooms={<RoomsSidebar selectedId={section === "rooms" ? sectionId ?? null : null} onSelect={(roomId) => router.push(`/rooms/${roomId}`)} />}
          footer={<span className="ui-shell__email" title={identity.email}>{identity.email}</span>}
        />
        <main className="ui-shell__main">{children}</main>
      </div>
    </RoomsProvider>
  );
}
