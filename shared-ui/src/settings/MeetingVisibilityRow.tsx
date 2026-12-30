"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { SettingsRow, Toggle } from "./SettingsRow";

export interface MeetingVisibilityView {
  public: boolean;
  canEdit: boolean;
}

export type MeetingVisibilityChange = { public: boolean; includePast: boolean };

const queryKey = ["meetings-visibility"] as const;

/** The workspace's meeting sharing switch. Each app supplies how it reaches the backend. */
export function MeetingVisibilityRow({ load, save }: {
  load: () => Promise<MeetingVisibilityView>;
  save: (change: MeetingVisibilityChange) => Promise<void>;
}) {
  const labelId = useId();
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const loadRef = useRef(load);
  loadRef.current = load;
  const { data: view } = useQuery({ queryKey, queryFn: () => loadRef.current(), retry: false });
  const change = useMutation({
    mutationFn: (next: MeetingVisibilityChange) => save(next),
    onMutate: async (next) => {
      setConfirming(false);
      await client.cancelQueries({ queryKey });
      const previous = client.getQueryData<MeetingVisibilityView>(queryKey);
      if (previous) client.setQueryData<MeetingVisibilityView>(queryKey, { ...previous, public: next.public });
      return { previous };
    },
    onError: (_error, _next, context) => {
      if (context?.previous) client.setQueryData(queryKey, context.previous);
    },
  });

  if (!view) return null;
  const helper = view.public
    ? "Everyone on your team can see meetings from Fireflies and Granola. Draft uses them in company context. Meetings already shared stay shared if you turn this off."
    : "Meetings from Fireflies and personal Granola connections stay private to the person who connected them.";

  return (
    <li>
      <SettingsRow
        label="Make meetings public in workspace"
        labelId={labelId}
        helper={view.canEdit ? helper : `${helper} Only an admin can change this.`}
        control={
          <Toggle
            checked={view.public}
            labelledBy={labelId}
            disabled={!view.canEdit || change.isPending}
            onChange={(next) => (next ? setConfirming(true) : change.mutate({ public: false, includePast: false }))}
          />
        }
      />
      {confirming && (
        <div className="ui-webhook__block ui-webhook__panel" role="group" aria-label="Choose which meetings to share">
          <p><strong>Share past meetings too?</strong> <span className="ui-muted">They can include private calls, and this cannot be undone here.</span></p>
          <div className="ui-webhook__actions">
            <button type="button" autoFocus className="ui-btn" onClick={() => change.mutate({ public: true, includePast: false })}>New meetings only</button>
            <button type="button" className="ui-btn" onClick={() => change.mutate({ public: true, includePast: true })}>New and past meetings</button>
            <button type="button" className="ui-link" onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        </div>
      )}
      {change.isError && <p className="ui-error" role="alert">Could not save your choice. Try again.</p>}
    </li>
  );
}
