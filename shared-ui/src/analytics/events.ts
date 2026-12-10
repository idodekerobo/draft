// Analytics events emitted by shared screens or by both apps. Props hold coded
// values only: never message or file content, paths, names, emails or typed text.

import type { HarnessId } from "draft-core/harnesses";

export const PLATFORM_PROPERTY = "platform";
export type AnalyticsPlatform = "web" | "desktop" | "landing";

/** How a person reached a session: inside the app, or from a URL such as a shared link. */
export type SessionEntry = "list" | "direct";

export type FlowStep = "confirm_join" | "what_draft_knows" | "connect_tools" | "give_source" | "agents" | "routines" | "reading" | "ready" | "first_context";

/** Where a creator came from. Always a coded value, never the raw query string. */
export type SignupSource = "download" | "join" | "desktop" | "multiplayer-coding" | "direct";

export type DownloadSurface = "sources_step" | "agents_step" | "reading_step" | "download_page" | "settings";

export type SharedAnalyticsEvent =
  | { event: "invite_viewed";              props: Record<string, never> }
  | { event: "account_created";            props: { method: "email" | "google" } }
  | { event: "org_create_viewed";          props: { source: SignupSource } }
  | { event: "org_created";                props: { source: SignupSource } }
  | { event: "org_create_failed";          props: { reason: "invalid_name" | "already_in_organization" | "network" | "server" } }
  | { event: "invite_link_copied";         props: { surface: "reading" | "ready" | "first_context" } }
  | { event: "desktop_download_clicked";   props: { surface: DownloadSurface } }
  | { event: "onboarding_finish_chosen";   props: { choice: "web" | "desktop" } }
  | { event: "invite_joined";              props: Record<string, never> }
  | { event: "onboarding_step_viewed";     props: { step: FlowStep } }
  | { event: "onboarding_completed";       props: { step: FlowStep } }
  | { event: "onboarding_skipped";         props: { step: FlowStep } }
  | { event: "analytics_consent_granted";  props: Record<string, never> }
  | { event: "first_tool_connected";       props: { source: string } }
  | { event: "integration_connected";      props: { source: string } }
  | { event: "integration_disconnected";   props: { source: string } }
  | { event: "integration_channels_updated"; props: { source: string } }
  | { event: "routine_setup_started"; props: Record<string, never> }
  | { event: "routine_result_viewed"; props: { live_session_id: string } }
  | { event: "home_viewed";                props: { needs_you_count: number } }
  | { event: "get_started_dismissed";     props: { complete: boolean } }
  | { event: "home_card_opened";           props: { kind: "approval" | "input_request" | "connection_attention" } }
  | { event: "session_viewed";             props: { live_session_id: string; is_owner: boolean; entry: SessionEntry } }
  | { event: "session_started";            props: { live_session_id: string; harness: HarnessId; model: string; effort: string; runtime?: "local" | "cloud" } }
  | { event: "session_message_sent";       props: { live_session_id: string; is_owner: boolean } };

export type SharedEventName = SharedAnalyticsEvent["event"];

export type TrackFn = <E extends SharedEventName>(
  event: E,
  props: Extract<SharedAnalyticsEvent, { event: E }>["props"],
) => void;
