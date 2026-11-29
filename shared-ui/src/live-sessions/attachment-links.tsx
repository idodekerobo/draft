"use client";

import { createContext, useContext } from "react";
import { useQuery } from "../query";

/** Gets a short-lived link to a file of this session. The app's own sign-in is needed, so a bare <img> cannot ask for it. */
export type AttachmentUrlFetcher = (attachmentId: string) => Promise<string>;

const AttachmentLinks = createContext<AttachmentUrlFetcher | null>(null);
export const AttachmentLinksProvider = AttachmentLinks.Provider;

// The server's link lasts ten minutes, so a chip that stays on screen asks again a little before that.
const REFRESH_MS = 8 * 60_000;

export function useAttachmentUrl(attachmentId: string) {
  const fetchUrl = useContext(AttachmentLinks);
  return useQuery({
    queryKey: ["attachment-url", attachmentId],
    queryFn: () => fetchUrl!(attachmentId),
    enabled: fetchUrl !== null,
    staleTime: REFRESH_MS,
    refetchInterval: REFRESH_MS,
    retry: false,
  });
}

/** Whether the app can make links. Without it, files show as names only. */
export const useAttachmentLinksAvailable = (): boolean => useContext(AttachmentLinks) !== null;
