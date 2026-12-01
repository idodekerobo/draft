const GRANOLA_API_BASE_URL = "https://public-api.granola.ai/v1";

export interface GranolaNoteSpeaker {
  source: string;
  diarization_label?: string;
  name?: string;
  attribution?: string;
}

export interface GranolaTranscriptItem {
  speaker: GranolaNoteSpeaker;
  text: string;
}

export interface GranolaNoteOwner {
  name: string;
  email: string;
}

export interface GranolaCalendarEvent {
  event_title?: string;
  scheduled_start_time?: string;
  scheduled_end_time?: string;
}

export interface GranolaNote {
  id: string;
  title: string;
  owner?: GranolaNoteOwner;
  calendar_event?: GranolaCalendarEvent;
  summary?: string;
  transcript?: GranolaTranscriptItem[];
  created_at?: string;
  updated_at?: string;
}

export class GranolaTranscriptTooLargeError extends Error {
  constructor(public readonly noteId: string) {
    super(`Granola transcript for note ${noteId} is too large to return inline`);
    this.name = "GranolaTranscriptTooLargeError";
  }
}

function authHeaders(apiToken: string): Record<string, string> {
  return { Authorization: `Bearer ${apiToken}` };
}

async function parseErrorBody(response: Response): Promise<string> {
  return await response.text().catch(() => "");
}

/**
 * Fetches one Granola note with its transcript inline. A still-processing
 * or never-summarized note 404s here -- callers treat that like any other
 * fetch error rather than special-casing it.
 */
export async function fetchGranolaNote(apiToken: string, noteId: string): Promise<GranolaNote> {
  const response = await fetch(`${GRANOLA_API_BASE_URL}/notes/${noteId}?include=transcript`, {
    headers: authHeaders(apiToken),
  });

  if (response.status === 413) {
    throw new GranolaTranscriptTooLargeError(noteId);
  }
  if (!response.ok) {
    const body = await parseErrorBody(response);
    throw new Error(`Granola API request failed for note ${noteId}: ${response.status} ${response.statusText} ${body}`);
  }

  return (await response.json()) as GranolaNote;
}

/** Fetches a note, falling back to a separate transcript fetch when the inline one is too large. */
export async function fetchGranolaNoteWithTranscriptFallback(
  apiToken: string,
  noteId: string,
): Promise<GranolaNote> {
  try {
    return await fetchGranolaNote(apiToken, noteId);
  } catch (error) {
    if (!(error instanceof GranolaTranscriptTooLargeError)) throw error;

    const [noteResponse, transcriptResponse] = await Promise.all([
      fetch(`${GRANOLA_API_BASE_URL}/notes/${noteId}`, { headers: authHeaders(apiToken) }),
      fetch(`${GRANOLA_API_BASE_URL}/notes/${noteId}/transcript`, { headers: authHeaders(apiToken) }),
    ]);

    if (!noteResponse.ok) {
      const body = await parseErrorBody(noteResponse);
      throw new Error(`Granola API request failed for note ${noteId}: ${noteResponse.status} ${noteResponse.statusText} ${body}`);
    }
    if (!transcriptResponse.ok) {
      const body = await parseErrorBody(transcriptResponse);
      throw new Error(`Granola API request failed for transcript ${noteId}: ${transcriptResponse.status} ${transcriptResponse.statusText} ${body}`);
    }

    const note = (await noteResponse.json()) as GranolaNote;
    const transcript = (await transcriptResponse.json()) as { transcript?: GranolaTranscriptItem[] };
    return { ...note, transcript: transcript.transcript ?? [] };
  }
}

export interface ListGranolaNotesResult {
  notes: GranolaNote[];
  hasMore: boolean;
  cursor?: string;
}

/** Lists notes created after a timestamp, one page at a time. */
export async function listGranolaNotes(
  apiToken: string,
  options: { createdAfter: string; cursor?: string },
): Promise<ListGranolaNotesResult> {
  const params = new URLSearchParams({ created_after: options.createdAfter });
  if (options.cursor) params.set("cursor", options.cursor);

  const response = await fetch(`${GRANOLA_API_BASE_URL}/notes?${params.toString()}`, {
    headers: authHeaders(apiToken),
  });
  if (!response.ok) {
    const body = await parseErrorBody(response);
    throw new Error(`Granola API request failed listing notes: ${response.status} ${response.statusText} ${body}`);
  }

  const payload = (await response.json()) as { notes?: GranolaNote[]; hasMore?: boolean; cursor?: string };
  return {
    notes: payload.notes ?? [],
    hasMore: Boolean(payload.hasMore),
    cursor: payload.cursor,
  };
}

/**
 * Every note from the last `sinceDays` days, paginated. The 250ms delay
 * between pages keeps a large backfill under Granola's 5 req/s rate limit.
 */
export async function listGranolaNotesSince(
  apiToken: string,
  sinceDays: number,
  deps: { now?: () => Date; delayMs?: (ms: number) => Promise<void> } = {},
): Promise<GranolaNote[]> {
  const now = deps.now ?? (() => new Date());
  const delay = deps.delayMs ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const createdAfter = new Date(now().getTime() - sinceDays * 24 * 60 * 60 * 1000).toISOString();

  const notes: GranolaNote[] = [];
  let cursor: string | undefined;
  do {
    const page = await listGranolaNotes(apiToken, { createdAfter, cursor });
    notes.push(...page.notes);
    cursor = page.hasMore ? page.cursor : undefined;
    if (cursor) await delay(250);
  } while (cursor);

  return notes;
}

export class GranolaApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "GranolaApiError";
  }
}

export interface GranolaSearchPassage {
  text: string;
  startTime: string | null;
}

export interface GranolaSearchHit {
  id: string;
  title: string;
  date: string;
  passages: GranolaSearchPassage[];
}

export interface GranolaSearchPage {
  notes: GranolaSearchHit[];
  hasMore: boolean;
  cursor: string | null;
  incomplete: boolean;
}

export interface GranolaTranscriptPage {
  text: string;
  hasMore: boolean;
  cursor: string | null;
}

async function granolaJson(apiToken: string, path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(`${GRANOLA_API_BASE_URL}${path}`, {
    ...init,
    headers: { ...authHeaders(apiToken), ...(init.body ? { "Content-Type": "application/json" } : {}) },
  });
  if (!response.ok) throw new GranolaApiError(`Granola API request failed with status ${response.status}`, response.status);
  return response.json();
}

/** One page of notes, newest by creation time. A summary must already exist or Granola omits the note. */
export async function listGranolaNotesPage(
  apiToken: string,
  options: { createdAfter?: string; createdBefore?: string; pageSize: number; cursor?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ notes: GranolaNote[]; hasMore: boolean; cursor: string | null }> {
  const params = new URLSearchParams({ page_size: String(options.pageSize) });
  if (options.createdAfter) params.set("created_after", options.createdAfter);
  if (options.createdBefore) params.set("created_before", options.createdBefore);
  if (options.cursor) params.set("cursor", options.cursor);
  const payload = await granolaJson(apiToken, `/notes?${params.toString()}`, { method: "GET" }, fetchImpl) as {
    notes?: GranolaNote[];
    hasMore?: boolean;
    cursor?: string | null;
  };
  return { notes: payload.notes ?? [], hasMore: Boolean(payload.hasMore), cursor: payload.cursor ?? null };
}

async function searchGranola(
  apiToken: string,
  path: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<GranolaSearchPage> {
  const payload = await granolaJson(apiToken, path, { method: "POST", body: JSON.stringify(body) }, fetchImpl) as {
    notes?: Array<GranolaNote & { meeting_at?: string; passages?: { text?: string; start_time?: string | null }[] }>;
    hasMore?: boolean;
    cursor?: string | null;
    completion_status?: string;
  };
  return {
    notes: (payload.notes ?? []).filter((note) => note.id).map((note) => ({
      id: note.id,
      title: note.title ?? "Untitled meeting",
      date: note.meeting_at ?? note.created_at ?? "",
      passages: (note.passages ?? []).slice(0, 2).map((passage) => ({ text: passage.text ?? "", startTime: passage.start_time ?? null })),
    })),
    hasMore: Boolean(payload.hasMore),
    cursor: payload.cursor ?? null,
    incomplete: payload.completion_status === "incomplete",
  };
}

/** Titles and summaries. One keyword entry, so every word must appear, in any order. */
export function searchGranolaNotes(
  apiToken: string,
  options: { query?: string; fromDate?: string; toDate?: string; pageSize: number; cursor?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<GranolaSearchPage> {
  const body: Record<string, unknown> = { page_size: options.pageSize };
  if (options.cursor) body.cursor = options.cursor;
  else {
    if (options.query) body.keywords = [options.query];
    if (options.fromDate) body.from_date = options.fromDate;
    if (options.toDate) body.to_date = options.toDate;
  }
  return searchGranola(apiToken, "/notes/search", body, fetchImpl);
}

/** Transcript passages. keywords is required unless this is a cursor page. */
export function searchGranolaTranscripts(
  apiToken: string,
  options: { query?: string; fromDate?: string; toDate?: string; pageSize: number; cursor?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<GranolaSearchPage> {
  const body: Record<string, unknown> = { page_size: options.pageSize };
  if (options.cursor) body.cursor = options.cursor;
  else {
    body.keywords = [options.query];
    if (options.fromDate) body.from_date = options.fromDate;
    if (options.toDate) body.to_date = options.toDate;
  }
  return searchGranola(apiToken, "/notes/transcripts/search", body, fetchImpl);
}

/** The note without its transcript. */
export async function fetchGranolaNoteBody(
  apiToken: string,
  noteId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GranolaNote> {
  return await granolaJson(apiToken, `/notes/${encodeURIComponent(noteId)}`, { method: "GET" }, fetchImpl) as GranolaNote;
}

/** One page of a transcript. fromTime is ignored by Granola once cursor is set. */
export async function fetchGranolaTranscriptPage(
  apiToken: string,
  noteId: string,
  options: { cursor?: string; fromTime?: string; pageSize?: number },
  fetchImpl: typeof fetch = fetch,
): Promise<GranolaTranscriptPage> {
  const params = new URLSearchParams({ page_size: String(options.pageSize ?? 50) });
  if (options.cursor) params.set("cursor", options.cursor);
  else if (options.fromTime) params.set("from_time", options.fromTime);
  const payload = await granolaJson(apiToken, `/notes/${encodeURIComponent(noteId)}/transcript?${params.toString()}`, { method: "GET" }, fetchImpl) as {
    transcript?: GranolaTranscriptItem[];
    hasMore?: boolean;
    cursor?: string | null;
  };
  const text = (payload.transcript ?? []).map((item) => `${item.speaker.name ?? item.speaker.diarization_label ?? "Speaker"}: ${item.text ?? ""}`).join("\n");
  return { text, hasMore: Boolean(payload.hasMore), cursor: payload.cursor ?? null };
}
