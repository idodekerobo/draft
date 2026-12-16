import type { LiveSessionEvent } from "draft-core/live-sessions";
import { serviceClient } from "../../../../db/client";
import { loadDisplayNames } from "../../../../routes/session-display-names";
import { loadTurnAttachments } from "../attachments/load";
import { loadTurnAuthors } from "./authors";
import { nameEvents } from "./message";

/** Loads what `nameEvents` needs. With no viewer, a lead's name reads "Draft". Throws when a lookup fails. */
export async function enrichEvents(workspaceId: string, sessionId: string, rows: LiveSessionEvent[], viewerUserId: string | null): Promise<LiveSessionEvent[]> {
  const [authors, files] = await Promise.all([
    loadTurnAuthors(workspaceId, sessionId, rows, viewerUserId),
    loadTurnAttachments(workspaceId, sessionId, rows),
  ]);
  if (!authors.ok) throw authors.error;
  if (!files.ok) throw files.error;
  const names = await loadDisplayNames(serviceClient, [...new Set(authors.bySeq.values())], []);
  if (!names.ok) throw new Error(names.code);
  return nameEvents(rows, authors, files, names.users);
}
