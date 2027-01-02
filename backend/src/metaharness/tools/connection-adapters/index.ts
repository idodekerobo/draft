import type { SupabaseClient } from "@supabase/supabase-js";
import { createCalendarAdapter, type CalendarToolDeps } from "./google-calendar";
import { createDriveAdapter, type DriveToolDeps } from "./google-drive";
import { createFirefliesAdapter, type FirefliesDeps } from "./fireflies";
import { createGithubAdapter, type GithubDeps } from "./github";
import { createGmailAdapter, type GmailDeps } from "./gmail";
import { createGranolaAdapter, type GranolaDeps } from "./granola";
import { createSlackAdapter, type SlackChannelDeps, type SlackDeps } from "./slack";
import type { ConnectionAdapter } from "./types";

export type { AdapterContext, BrowseInput, BrowseResult, ConnectionAdapter, ConnectionVerb, CreateInput, DeleteInput, EditInput, PostInput, ProviderAction, ReadInput, ScopeInput, SearchInput } from "./types";

export interface ConnectionAdapterDeps {
  github?: GithubDeps;
  slack?: SlackDeps;
  slackChannels?: Partial<SlackChannelDeps>;
  gmail?: GmailDeps;
  drive?: DriveToolDeps;
  calendar?: CalendarToolDeps;
  fireflies?: FirefliesDeps;
  granola?: GranolaDeps;
  /** Tests add providers here. A test adapter is found before a built-in with the same name. */
  extra?: ReadonlyArray<ConnectionAdapter>;
}

/** Every provider the connections.* tools can answer for. A new provider is one file and one line here. */
export function createConnectionAdapters(client: SupabaseClient, deps: ConnectionAdapterDeps = {}): ConnectionAdapter[] {
  return [
    ...(deps.extra ?? []),
    createGithubAdapter(client, deps.github),
    createSlackAdapter(client, deps.slack, deps.slackChannels),
    createGmailAdapter(client, deps.gmail),
    createDriveAdapter(client, deps.drive),
    createCalendarAdapter(client, deps.calendar),
    createFirefliesAdapter(client, deps.fireflies),
    createGranolaAdapter(client, deps.granola),
  ];
}
