"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PushCategory, PushSettings } from "draft-core/push";
import { useId, useRef } from "react";
import { Skeleton, SkeletonRegion } from "../loading/Skeleton";
import { SettingsRow, Toggle } from "./SettingsRow";

const queryKey = ["push-settings"] as const;

const ROWS: ReadonlyArray<{ key: PushCategory; label: string; helper: string }> = [
  { key: "dm", label: "Direct messages and group chats", helper: "Every new message in your chats." },
  { key: "mention", label: "Mentions", helper: "When someone writes @ and your name." },
  { key: "thread_reply", label: "Replies in your threads", helper: "Threads you started or replied in." },
  { key: "channel_message", label: "All channel messages", helper: "Every message in every channel. You can also choose per channel, in its header." },
];

/** What a person is notified about. Each app supplies how it reaches the backend. */
export function PushSettingsRows({ load, save }: {
  load: () => Promise<PushSettings>;
  save: (changes: Partial<PushSettings>) => Promise<PushSettings>;
}) {
  const id = useId();
  const client = useQueryClient();
  const loadRef = useRef(load);
  loadRef.current = load;
  const { data: settings, isError, refetch } = useQuery({ queryKey, queryFn: () => loadRef.current(), retry: false });
  const change = useMutation({
    mutationFn: save,
    // Shown at once, and put back if the save fails.
    onMutate: async (changes) => {
      await client.cancelQueries({ queryKey });
      const previous = client.getQueryData<PushSettings>(queryKey);
      if (previous) client.setQueryData<PushSettings>(queryKey, { ...previous, ...changes });
      return { previous };
    },
    onError: (_error, _changes, context) => { if (context?.previous) client.setQueryData(queryKey, context.previous); },
  });

  if (isError && !settings) return <li><p className="ui-error" role="alert">Could not load your notification settings. <button type="button" className="ui-link" onClick={() => void refetch()}>Retry</button></p></li>;
  return (
    <>
      {ROWS.map((row) => (
        <li key={row.key}>
          <SettingsRow label={row.label} labelId={`${id}-${row.key}`} helper={row.helper}
            control={settings
              ? <Toggle checked={settings[row.key]} labelledBy={`${id}-${row.key}`} onChange={(next) => change.mutate({ [row.key]: next })} />
              : <SkeletonRegion label={`Loading ${row.label}`}><Skeleton width={36} height={20} /></SkeletonRegion>} />
        </li>
      ))}
      {change.isError && <li><p className="ui-error" role="alert">Could not save your choice. Try again.</p></li>}
    </>
  );
}
