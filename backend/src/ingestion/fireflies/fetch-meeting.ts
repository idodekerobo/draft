const FIREFLIES_GRAPHQL_URL = "https://api.fireflies.ai/graphql";

const TRANSCRIPT_QUERY = `
  query Transcript($meetingId: String!) {
    transcript(id: $meetingId) {
      id
      title
      date
      participants
      meeting_attendees {
        displayName
        name
        email
      }
      summary {
        short_summary
        overview
        action_items
        outline
      }
      sentences {
        speaker_name
        text
      }
    }
  }
`;

interface FirefliesGraphQLAttendee {
  displayName?: string | null;
  name?: string | null;
  email?: string | null;
}

interface FirefliesGraphQLSummary {
  short_summary?: string | null;
  overview?: string | null;
  action_items?: string | null;
  outline?: string | null;
}

interface FirefliesGraphQLSentence {
  speaker_name?: string | null;
  text?: string | null;
}

interface FirefliesGraphQLTranscript {
  id: string;
  title: string;
  date: number | string;
  participants?: string[] | null;
  meeting_attendees?: FirefliesGraphQLAttendee[] | null;
  summary?: FirefliesGraphQLSummary | null;
  sentences?: FirefliesGraphQLSentence[] | null;
}

interface FirefliesGraphQLResponse {
  data?: { transcript: FirefliesGraphQLTranscript | null };
  errors?: { message: string }[];
}

export interface FirefliesMeetingData {
  meetingId: string;
  title: string;
  occurredAt: string; // ISO
  attendees: string[];
  /** Lowercased, from the attendee list. Kept so a person can be matched to a meeting by email. */
  attendeeEmails?: string[];
  shortSummary?: string;
  overview?: string;
  actionItems?: string;
  outline?: string;
  sentences: { speakerName: string; text: string }[];
}

function toIsoDate(date: number | string): string {
  if (typeof date === "number") {
    return new Date(date).toISOString();
  }
  const parsedNumeric = Number(date);
  if (!Number.isNaN(parsedNumeric) && date.trim() !== "") {
    return new Date(parsedNumeric).toISOString();
  }
  return new Date(date).toISOString();
}

const USER_QUERY = `
  query CurrentUser {
    user {
      user_id
      name
      email
    }
  }
`;

interface FirefliesGraphQLUser {
  user_id?: string | null;
  name?: string | null;
  email?: string | null;
}

interface FirefliesUserGraphQLResponse {
  data?: { user: FirefliesGraphQLUser | null };
  errors?: { message: string }[];
}

export interface FirefliesAccountIdentity {
  externalAccountId: string;
  displayName: string | null;
}

// Verified against the Fireflies GraphQL API: `user` returns the token's own
// account -- there is no separate "whoami"/introspection endpoint.
export async function fetchFirefliesAccountIdentity(apiToken: string): Promise<FirefliesAccountIdentity> {
  const response = await fetch(FIREFLIES_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiToken}`,
    },
    body: JSON.stringify({ query: USER_QUERY }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Fireflies API request failed for account identity: ${response.status} ${response.statusText} ${body}`);
  }

  const payload = (await response.json()) as FirefliesUserGraphQLResponse;
  if (payload.errors && payload.errors.length > 0) {
    throw new Error(`Fireflies API returned errors for account identity: ${payload.errors.map((e) => e.message).join("; ")}`);
  }

  const user = payload.data?.user;
  const externalAccountId = user?.user_id || user?.email;
  if (!externalAccountId) {
    throw new Error("Fireflies API returned no account identity for this token");
  }

  return {
    externalAccountId,
    displayName: user?.name || user?.email || null,
  };
}

const RECENT_TRANSCRIPTS_QUERY = `
  query RecentTranscripts($limit: Int) {
    transcripts(limit: $limit) { id }
  }
`;

/** Ids only. The onboarding import then uses ingestFirefliesMeeting, which does not enqueue follow-ups. */
export async function listRecentFirefliesTranscriptIds(apiToken: string, limit: number): Promise<string[]> {
  const response = await fetch(FIREFLIES_GRAPHQL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
    body: JSON.stringify({ query: RECENT_TRANSCRIPTS_QUERY, variables: { limit } }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Fireflies API request failed listing transcripts: ${response.status} ${body}`);
  }
  const payload = (await response.json()) as { data?: { transcripts?: Array<{ id?: string }> }; errors?: { message: string }[] };
  if (payload.errors?.length) throw new Error(`Fireflies API returned errors listing transcripts: ${payload.errors.map((error) => error.message).join("; ")}`);
  return (payload.data?.transcripts ?? []).map((transcript) => transcript.id).filter((id): id is string => Boolean(id));
}

export async function fetchFirefliesMeeting(
  apiToken: string,
  meetingId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FirefliesMeetingData> {
  const response = await fetchImpl(FIREFLIES_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiToken}`,
    },
    body: JSON.stringify({
      query: TRANSCRIPT_QUERY,
      variables: { meetingId },
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Fireflies API request failed for transcript ${meetingId}: ${response.status} ${response.statusText} ${body}`,
    );
  }

  const payload = (await response.json()) as FirefliesGraphQLResponse;

  if (payload.errors && payload.errors.length > 0) {
    throw new Error(
      `Fireflies API returned errors for transcript ${meetingId}: ${payload.errors
        .map((e) => e.message)
        .join("; ")}`,
    );
  }

  const transcript = payload.data?.transcript;
  if (!transcript) {
    throw new Error(`Fireflies API returned no transcript for id ${meetingId}`);
  }

  const attendeesFromAttendeeList = (transcript.meeting_attendees ?? [])
    .map((a) => a.displayName || a.name || a.email)
    .filter((v): v is string => Boolean(v));
  const attendees =
    attendeesFromAttendeeList.length > 0
      ? attendeesFromAttendeeList
      : (transcript.participants ?? []).filter((v): v is string => Boolean(v));

  const attendeeEmails = [
    ...new Set(
      (transcript.meeting_attendees ?? [])
        .map((a) => a.email?.trim().toLowerCase())
        .filter((v): v is string => Boolean(v)),
    ),
  ];

  const sentences = (transcript.sentences ?? []).map((s) => ({
    speakerName: s.speaker_name ?? "Unknown speaker",
    text: s.text ?? "",
  }));

  return {
    meetingId: transcript.id ?? meetingId,
    title: transcript.title ?? "Untitled meeting",
    occurredAt: toIsoDate(transcript.date),
    attendees,
    attendeeEmails,
    shortSummary: transcript.summary?.short_summary ?? undefined,
    overview: transcript.summary?.overview ?? undefined,
    actionItems: transcript.summary?.action_items ?? undefined,
    outline: transcript.summary?.outline ?? undefined,
    sentences,
  };
}

export class FirefliesApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "FirefliesApiError";
  }
}

export interface FirefliesTranscriptListItem {
  id: string;
  title: string;
  date: string;
}

const TRANSCRIPT_LIST_QUERY = `
  query Transcripts($keyword: String, $scope: String, $fromDate: DateTime, $toDate: DateTime, $limit: Int, $skip: Int) {
    transcripts(keyword: $keyword, scope: $scope, fromDate: $fromDate, toDate: $toDate, limit: $limit, skip: $skip) {
      id
      title
      date
    }
  }
`;

const TRANSCRIPT_NOTES_QUERY = `
  query TranscriptNotes($meetingId: String!) {
    transcript(id: $meetingId) {
      id
      title
      date
      summary { short_summary overview action_items outline }
    }
  }
`;

const TRANSCRIPT_TEXT_QUERY = `
  query TranscriptText($meetingId: String!) {
    transcript(id: $meetingId) {
      id
      title
      date
      sentences { speaker_name text }
    }
  }
`;

async function firefliesGraphQL(
  apiToken: string,
  query: string,
  variables: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const response = await fetchImpl(FIREFLIES_GRAPHQL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) throw new FirefliesApiError(`Fireflies API request failed with status ${response.status}`, response.status);
  const payload = (await response.json()) as { data?: unknown; errors?: { message: string }[] };
  if (payload.errors && payload.errors.length > 0) {
    throw new FirefliesApiError("Fireflies API returned errors", response.status);
  }
  return payload.data;
}

/** Recent or keyword-matched transcripts. The query asks for id, title and date only. */
export async function listFirefliesTranscripts(
  apiToken: string,
  options: { keyword?: string; scope?: "title" | "sentences"; fromDate?: string; toDate?: string; limit: number; skip: number },
  fetchImpl: typeof fetch = fetch,
): Promise<FirefliesTranscriptListItem[]> {
  const data = await firefliesGraphQL(apiToken, TRANSCRIPT_LIST_QUERY, {
    keyword: options.keyword ?? null,
    scope: options.keyword ? options.scope ?? "title" : null,
    fromDate: options.fromDate ?? null,
    toDate: options.toDate ?? null,
    limit: options.limit,
    skip: options.skip,
  }, fetchImpl) as { transcripts?: { id?: string; title?: string | null; date?: number | string }[] };
  return (data.transcripts ?? []).filter((item) => item.id).map((item) => ({
    id: item.id!,
    title: item.title ?? "Untitled meeting",
    date: item.date === undefined || item.date === "" ? "" : toIsoDate(item.date),
  }));
}

/** One meeting's summary fields, without its sentences. */
export async function fetchFirefliesNotes(
  apiToken: string,
  meetingId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; title: string; date: string; text: string } | null> {
  const data = await firefliesGraphQL(apiToken, TRANSCRIPT_NOTES_QUERY, { meetingId }, fetchImpl) as {
    transcript?: FirefliesGraphQLTranscript | null;
  };
  const transcript = data.transcript;
  if (!transcript) return null;
  const text = [transcript.summary?.short_summary, transcript.summary?.overview, transcript.summary?.action_items, transcript.summary?.outline]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join("\n\n");
  return { id: transcript.id ?? meetingId, title: transcript.title ?? "Untitled meeting", date: meetingDate(transcript.date), text };
}

function meetingDate(date: number | string | undefined): string {
  return date === undefined || date === "" ? "" : toIsoDate(date);
}

/** One meeting's spoken lines, without its summary. */
export async function fetchFirefliesTranscriptText(
  apiToken: string,
  meetingId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; title: string; date: string; text: string } | null> {
  const data = await firefliesGraphQL(apiToken, TRANSCRIPT_TEXT_QUERY, { meetingId }, fetchImpl) as {
    transcript?: FirefliesGraphQLTranscript | null;
  };
  const transcript = data.transcript;
  if (!transcript) return null;
  const text = (transcript.sentences ?? []).map((sentence) => `${sentence.speaker_name ?? "Unknown speaker"}: ${sentence.text ?? ""}`).join("\n");
  return { id: transcript.id ?? meetingId, title: transcript.title ?? "Untitled meeting", date: meetingDate(transcript.date), text };
}
