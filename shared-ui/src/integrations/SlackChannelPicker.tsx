"use client";

// SlackChannelPicker.tsx — channel checkbox list for Slack connection and membership management.

import { useQuery } from "@tanstack/react-query";
import { useIntegrationActions } from "./IntegrationActionsContext";
import type { SlackChannelOption } from "../types";
import { SkeletonLines } from "../loading/Skeleton";

export interface SlackChannelPickerProps {
  /** Omit to use the token already saved for an already-connected integration. */
  botToken?: string;
  /** Persisted bot membership used to preselect channels in Settings. */
  memberChannelIds?: string[];
  selected: string[];
  onChange: (next: string[]) => void;
}

export function SlackChannelPicker({ botToken, memberChannelIds, selected, onChange }: SlackChannelPickerProps) {
  const { listSlackChannels } = useIntegrationActions();
  const membershipKey = memberChannelIds?.join(",") ?? "";
  const isManageMode = memberChannelIds !== undefined;
  const canLoad = !!botToken || isManageMode;
  const { data } = useQuery({
    // The key names a token by a short hash, so the token itself never sits in the cache key.
    queryKey: ["slack-channels", botToken ? tokenHash(botToken) : "saved", membershipKey],
    queryFn: async (): Promise<{ channels: SlackChannelOption[]; error: string | null }> => {
      try {
        const result = await listSlackChannels({ botToken });
        return result.ok ? { channels: result.channels ?? [], error: null } : { channels: [], error: result.error ?? "Could not load channels." };
      } catch {
        return { channels: [], error: "Could not load channels." };
      }
    },
    enabled: canLoad,
    retry: false,
    gcTime: botToken ? 0 : undefined,
  });
  const channels = canLoad ? data?.channels ?? null : [];
  const error = canLoad ? data?.error ?? null : "No saved Slack credential is available. Connect Slack again to choose channels.";

  function toggle(id: string) {
    onChange(selected.includes(id) ? selected.filter((c) => c !== id) : [...selected, id]);
  }

  if (channels === null) {
    return <SkeletonLines label="Loading channels" />;
  }
  if (error) {
    return <p className="slack-channel-picker__status slack-channel-picker__status--error">{error}</p>;
  }
  if (channels.length === 0) {
    return <p className="slack-channel-picker__status">No channels found. Create one in Slack first.</p>;
  }

  return (
    <div className="slack-channel-picker__body">
      {channels.map((channel) => (
        <label key={channel.id} className="slack-channel-picker__row">
          <input type="checkbox" checked={selected.includes(channel.id)} onChange={() => toggle(channel.id)} />
          <span className="slack-channel-picker__name">#{channel.name}</span>
          <span className="slack-channel-picker__meta">{channel.memberCount} members</span>
          {channel.isMember && <span className="slack-channel-picker__badge">already joined ✓</span>}
        </label>
      ))}
    </div>
  );
}

/** A short, one-way label for a token, so two tokens get two cache entries. */
function tokenHash(token: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) hash = Math.imul(hash ^ token.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}
