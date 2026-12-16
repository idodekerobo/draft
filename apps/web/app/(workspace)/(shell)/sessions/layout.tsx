"use client";

import { usePathname, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { SessionsLayout, usePendingStarts, withPendingSessions } from "draft-shared-ui";
import { useWorkspace } from "@/lib/workspace";
import { useWebLiveSessions } from "@/lib/live-sessions";
import { SessionEntryProvider, useSessionEntry } from "@/lib/session-entry";

export default function SessionsSectionLayout({ children }: { children: ReactNode }) {
  const selectedId = /^\/sessions\/([^/]+)/.exec(usePathname())?.[1] ?? null;
  return (
    <SessionEntryProvider firstSessionId={selectedId}>
      <SessionsSection selectedId={selectedId}>{children}</SessionsSection>
    </SessionEntryProvider>
  );
}

function SessionsSection({ selectedId, children }: { selectedId: string | null; children: ReactNode }) {
  const router = useRouter();
  const { markInAppNavigation } = useSessionEntry();
  const { sessions, isPending, isError, api, refetch } = useWebLiveSessions();
  const { pending } = usePendingStarts(useWorkspace().workspaceId);

  return (
    <SessionsLayout sessions={withPendingSessions(sessions, pending)} loading={isPending} failed={isError} selectedId={selectedId} api={api} onDeleted={(id) => {
        void refetch();
        if (id === selectedId) router.push("/sessions");
      }} onNew={() => { markInAppNavigation(); router.push("/sessions"); }} onSelect={(id) => {
        markInAppNavigation();
        router.push(`/sessions/${id}`);
      }}>
      {children}
    </SessionsLayout>
  );
}
