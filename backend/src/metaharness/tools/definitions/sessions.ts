import { createHash } from "node:crypto";
import { displayStatus, sessionCondition, type ConditionSession } from "draft-core/session-condition";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { requestingRunOf, type ToolCaller } from "draft-core/tools";
import { ControlRefusal, type ControlCaller } from "../../sessions/types";
import type { SessionControl } from "../../sessions/control";
import { defineTool, refuse, type ToolHandlerResult } from "../tool-registry";
import { REPLY_PAGE_CHARS, REPLY_PAGE_MAX_CHARS } from "../../sessions/reply";
import { requireUser } from "./shared";

const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 100;
const READ_MAX_LIMIT = 100;

type SessionCursor = { v: 1; binding: string; started_at: string; id: string };

function cursorBinding(filters: { provider: string | null; since: string | null; until: string | null }): string {
  return createHash("sha256").update(JSON.stringify(filters)).digest("base64url");
}

function parseCursor(value: string, binding: string): SessionCursor | null {
  try {
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (cursor.v !== 1 || cursor.binding !== binding || typeof cursor.started_at !== "string" ||
        Number.isNaN(Date.parse(cursor.started_at)) || typeof cursor.id !== "string" ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(cursor.id)) return null;
    return { ...(cursor as SessionCursor), started_at: new Date(cursor.started_at).toISOString() };
  } catch {
    return null;
  }
}

function normalizeDate(value: string | undefined): string | null | false {
  if (!value) return null;
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value);
  return Number.isNaN(date.getTime()) ? false : date.toISOString();
}

const AUDIT_TEXT_CHARS = 200;

/** The caller as session control sees it: always an agent acting for its owner, whatever surface it came through. */
function controlCaller(caller: ToolCaller, tool: string): ControlCaller {
  const user = sessionUser(caller, tool);
  return { actor: "agent", workspaceId: user.workspaceId, userId: user.userId, requestingRun: requestingRunOf(caller), sessionId: caller.sessionId ?? null };
}

function sessionUser(caller: ToolCaller, tool: string) {
  if (caller.origin.kind === "run" && caller.origin.run.kind === "routine" && caller.origin.run.onBehalfOf) {
    return { workspaceId: caller.workspaceId, userId: caller.origin.run.onBehalfOf };
  }
  return requireUser(caller, tool);
}

async function controlled(run: () => Promise<unknown>, summary?: string): Promise<ToolHandlerResult> {
  try {
    return { status: "ok", output: await run(), ...(summary ? { summary } : {}) };
  } catch (error) {
    if (error instanceof ControlRefusal) return refuse(error.code, error.message);
    throw error;
  }
}

export function createSessionTools(client: SupabaseClient, control?: SessionControl) {
  let shared = control;
  // Loaded on first use: the deployment settings are read only by a call that needs them.
  const sessionControl = async (): Promise<SessionControl> => {
    if (shared) return shared;
    const [{ productionStartDeps }, { appUrl }, { createSessionControl }] = await Promise.all([import("../../sessions/cloud/deps"), import("../../../config"), import("../../sessions/control")]);
    return (shared = createSessionControl({ client, startDeps: productionStartDeps, appUrl }));
  };

  const list = defineTool({
    name: "sessions.list",
    mcp: true,
    allowedOrigins: ["person", "routine"],
    description: "List interactive conversations created in the Draft app, newest first. Filter by harness/provider (for example codex) and date; pass next_cursor as cursor to continue. Captured coding sessions are source items; use sources.list with type coding_session for those.",
    input: z.object({
      provider: z.string().optional().describe("Harness id, such as claude or codex."),
      since: z.string().optional().describe("Inclusive UTC date or timestamp."),
      until: z.string().optional().describe("Exclusive UTC date or timestamp."),
      limit: z.number().int().min(1).max(LIST_MAX_LIMIT).optional(),
      cursor: z.string().optional(),
    }),
    auditArguments: ({ cursor, ...input }) => ({ ...input, cursor: cursor ? "[redacted]" : undefined }),
    handler: async ({ input, caller }) => {
      const user = sessionUser(caller, "sessions.list");
      const since = normalizeDate(input.since);
      const until = normalizeDate(input.until);
      if (since === false || until === false || (since && until && since >= until)) {
        return refuse("invalid_filter", "Use valid dates with since earlier than until.");
      }
      const filters = { provider: input.provider ?? null, since, until };
      const binding = cursorBinding(filters);
      const cursor = input.cursor ? parseCursor(input.cursor, binding) : null;
      if (input.cursor && !cursor) return refuse("invalid_cursor", "That cursor is invalid or belongs to different filters.");

      let query = client.from("sessions")
        .select("id, harness, model, title, status, started_at, ended_at, last_event_at, folder_name, owner_user_id, execution_target, waking, end_reason, open_approval_count, last_seq")
        .eq("workspace_id", user.workspaceId)
        .eq("session_type", "interactive")
        .is("deleted_at", null)
        // Another person's Home is dropped here, before the page limit.
        .or(`is_home.eq.false,owner_user_id.eq.${user.userId}`)
        .order("started_at", { ascending: false })
        .order("id", { ascending: false });
      if (filters.provider) query = query.eq("harness", filters.provider);
      if (since) query = query.gte("started_at", since);
      if (until) query = query.lt("started_at", until);
      if (cursor) query = query.or(`started_at.lt.${cursor.started_at},and(started_at.eq.${cursor.started_at},id.lt.${cursor.id})`);
      const limit = input.limit ?? LIST_DEFAULT_LIMIT;
      const { data, error } = await query.limit(limit + 1);
      if (error) throw new Error("App session listing failed.");

      const rows = (data ?? []) as Array<Record<string, unknown>>;
      const now = Date.now();
      const sessions = rows.slice(0, limit).map(({ owner_user_id, execution_target, waking, end_reason, open_approval_count, last_seq, ...row }) => {
        const { key, label } = displayStatus({ ...row, execution_target, waking, end_reason, open_approval_count, last_seq } as ConditionSession, now);
        return { ...row, condition: { key, label }, mine: owner_user_id === user.userId };
      });
      const last = rows.length > limit ? rows[limit - 1] : null;
      const nextCursor = last ? Buffer.from(JSON.stringify({
        v: 1, binding, started_at: last.started_at, id: last.id,
      }), "utf8").toString("base64url") : null;
      return { status: "ok" as const, output: { sessions, next_cursor: nextCursor, filters } };
    },
  });

  const read = defineTool({
    name: "sessions.read",
    mcp: true,
    allowedOrigins: ["person", "routine"],
    description: "Read a Draft app conversation and a page of its events. Pass next_after_seq as after_seq to continue. For captured coding session transcripts, use sources.read with representation transcript.",
    input: z.object({
      session_id: z.string().uuid(),
      after_seq: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(READ_MAX_LIMIT).optional(),
    }),
    handler: async ({ input, caller }) => {
      const user = sessionUser(caller, "sessions.read");
      const { data: session, error: sessionError } = await client.from("sessions")
        .select("id, harness, model, title, status, started_at, ended_at, end_reason, last_event_at, folder_name, git_remote, harness_version, is_home, owner_user_id, execution_target, waking, open_approval_count, last_seq")
        .eq("id", input.session_id)
        .eq("workspace_id", user.workspaceId)
        .eq("session_type", "interactive")
        .is("deleted_at", null)
        .maybeSingle();
      if (sessionError) throw new Error("App session read failed.");
      // A Home session is its owner's alone, and anyone else is told it does not exist.
      const { is_home: isHome, owner_user_id: ownerUserId, execution_target, waking, open_approval_count, last_seq, ...visible } = (session ?? {}) as Record<string, unknown>;
      if (!session || (isHome && ownerUserId !== user.userId)) return refuse("session_not_found", "Draft app session not found.");
      const condition = sessionCondition({ ...visible, execution_target, waking, open_approval_count, last_seq } as ConditionSession, [], Date.now());

      const after = input.after_seq ?? 0;
      const limit = input.limit ?? READ_MAX_LIMIT;
      const { data: events, error: eventsError } = await client.from("session_events")
        .select("seq, kind, payload, created_at")
        .eq("session_id", input.session_id)
        .eq("workspace_id", user.workspaceId)
        .gt("seq", after)
        .order("seq", { ascending: true })
        .limit(limit + 1);
      if (eventsError) throw new Error("App session events read failed.");
      const rows = events ?? [];
      const page = rows.slice(0, limit);
      return {
        status: "ok" as const,
        output: { session: { ...visible, condition: { key: condition.key, label: condition.label, detail: condition.detail } }, events: page, next_after_seq: rows.length > limit ? page.at(-1)?.seq ?? null : null },
      };
    },
  });

  const start = defineTool({
    name: "sessions.start", eventExempt: "Session activity has its own record in session_events, so it adds no workspace event",
    mcp: true,
    allowedOrigins: ["person", "routine"],
    description: "Start a Claude cloud session to do a task for your owner. Give the full task; the new session sees nothing else. Give it a short name (unique among the sessions you start) so you and its teammates can address it. It works alone and reports back to you. To have sessions work together, give them the same team: each is told who its teammates are and what they are doing, and can message them with sessions.send. Leave team out for unrelated tasks. If you are a Draft session, you are told automatically when its reply is done, and when it stops for a person's approval or answer (give a question's answer with sessions.answer once the person has told you what to say), so you do not need sessions.watch. Returns its name, id and url. The session is visible to your team.",
    input: z.object({
      task: z.string().min(1).max(10_000).describe("The full task. The new session sees nothing else."),
      request_id: z.string().min(1).max(200).describe("Any unique string. Reuse it to retry without starting twice."),
      name: z.string().max(40).optional().describe("A short handle such as researcher or reviewer: lowercase letters, digits, - and _. Unique among the sessions you start. Defaults to agent-1, agent-2 and so on."),
      title: z.string().max(200).optional().describe("A longer title shown in lists."),
      team: z.string().max(40).optional().describe("A team name such as triage: lowercase letters, digits, - and _. Sessions you start with the same team are teammates. Omit for a session that works alone."),
      harness: z.enum(["claude", "codex", "pi"]).optional().describe("The coding agent to run. Only claude can run as a started session today; the others are refused with a clear error, so this shape will not change when more are added. Defaults to claude."),
      model: z.string().optional().describe("A model alias of the harness. Omit for the default."),
      repo: z.string().optional().describe("A GitHub repository URL to start from. Needs branch."),
      branch: z.string().optional().describe("The branch of repo to start from."),
      network: z.enum(["restricted", "open"]).optional().describe("restricted (default) or open internet access."),
      cloud_environment: z.string().min(1).max(100).optional().describe("A cloud environment of the workspace, by name (see cloud.list_environments). The session gets its env vars and may reach its destinations. Omit for none."),
      watch: z.boolean().optional().describe("Whether to be told when the reply is done. Defaults to yes for a Draft session."),
    }),
    auditArguments: (input) => ({ ...input, task: input.task.slice(0, AUDIT_TEXT_CHARS) }),
    handler: ({ input, caller }) => controlled(async () => (await sessionControl()).start(controlCaller(caller, "sessions.start"), {
      task: input.task, requestId: input.request_id, name: input.name, team: input.team, title: input.title, harness: input.harness, model: input.model, repo: input.repo, branch: input.branch, network: input.network, watch: input.watch, cloudEnvironment: input.cloud_environment,
    })),
  });

  const send = defineTool({
    name: "sessions.send", eventExempt: "Session activity has its own record in session_events, so it adds no workspace event",
    mcp: true,
    allowedOrigins: ["person", "routine"],
    description: "Send a message to one of your owner's sessions: one you started, your lead, or a teammate. Give its name or session id. The recipient sees who it is from. It is delivered after the current reply unless steer is true; sleeping cloud sessions wake up. Set watch: true to be told when its reply to this message is done (Draft sessions only). Send only what you need and do not message back and forth in a loop.",
    input: z.object({
      session_id: z.string().min(1).max(200).describe("A session id, or the name of a session you started or of a teammate (a session started by the same parent). parent or lead is the session that started you."),
      text: z.string().min(1).max(10_000).describe("The message."),
      request_id: z.string().min(1).max(200).describe("Any unique string. Reuse it to retry without sending twice."),
      steer: z.boolean().optional().describe("Put the message into the reply that is running instead of after it."),
      watch: z.boolean().optional().describe("Be told when this session's reply to the message is done. Draft sessions only."),
    }),
    auditArguments: (input) => ({ ...input, text: input.text.slice(0, AUDIT_TEXT_CHARS) }),
    handler: ({ input, caller }) => controlled(async () => (await sessionControl()).send(controlCaller(caller, "sessions.send"), {
      sessionId: input.session_id, text: input.text, requestId: input.request_id, steer: input.steer, watch: input.watch,
    })),
  });

  const inspect = defineTool({
    name: "sessions.inspect",
    mcp: true,
    allowedOrigins: ["person", "routine"],
    description: "Check a session by name or id: running or idle, open approvals, its last reply, the sessions it started (children), its teammates (siblings) and what each is doing, url and last_reply_url. Give a person last_reply_url to show them the answer. A long reply comes in pages of ${REPLY_PAGE_CHARS} characters: while last_reply_next_offset is not null, call again with it as reply_offset to read on. When a result says its reply was cut, pass the reply_seq it names to read that exact reply.",
    input: z.object({
      session_id: z.string().min(1).max(200).describe("A session id, or the name of a session you started or of a teammate (a session started by the same parent). parent or lead is the session that started you."),
      reply_seq: z.number().int().min(0).optional().describe("The seq of the reply to read, as a cut note gives it. Defaults to the latest reply."),
      reply_offset: z.number().int().min(0).optional().describe("Characters of the reply to skip. Defaults to 0."),
      reply_limit: z.number().int().min(1).max(REPLY_PAGE_MAX_CHARS).optional().describe(`Most characters of the reply to return. Defaults to ${REPLY_PAGE_CHARS}.`),
    }),
    handler: ({ input, caller }) => controlled(async () => (await sessionControl()).inspect(controlCaller(caller, "sessions.inspect"), { sessionId: input.session_id, replySeq: input.reply_seq, replyOffset: input.reply_offset, replyLimit: input.reply_limit })),
  });

  const interrupt = defineTool({
    name: "sessions.interrupt", eventExempt: "Session activity has its own record in session_events, so it adds no workspace event",
    mcp: true,
    allowedOrigins: ["person"],
    description: "Stop a session's current work, by name or id. This also stops telling you about it. Use children: true to stop the sessions it started too.",
    input: z.object({
      session_id: z.string().min(1).max(200).describe("A session id, or the name of a session you started or of a teammate (a session started by the same parent). parent or lead is the session that started you."),
      request_id: z.string().min(1).max(200).describe("Any unique string. Reuse it to retry without stopping twice."),
      children: z.boolean().optional().describe("Also stop the sessions this one started."),
    }),
    handler: ({ input, caller }) => controlled(async () => (await sessionControl()).interrupt(controlCaller(caller, "sessions.interrupt"), {
      sessionId: input.session_id, requestId: input.request_id, children: input.children,
    })),
  });

  const watch = defineTool({
    name: "sessions.watch", eventExempt: "Session activity has its own record in session_events, so it adds no workspace event",
    mcp: true,
    allowedOrigins: ["person"],
    description: "Be told when a session's reply to a message is done, by name or id. Only needed for sessions you did not start; sessions.start already watches, and sessions.send can watch with watch: true. Only available to Draft sessions.",
    input: z.object({
      session_id: z.string().min(1).max(200).describe("A session id, or the name of a session you started or of a teammate (a session started by the same parent). parent or lead is the session that started you."),
      input_id: z.string().uuid().optional().describe("The message to wait for. Defaults to the latest one."),
    }),
    handler: ({ input, caller }) => controlled(async () => (await sessionControl()).watch(controlCaller(caller, "sessions.watch"), { sessionId: input.session_id, inputId: input.input_id })),
  });

  const answer = defineTool({
    name: "sessions.answer", eventExempt: "Session activity has its own record in session_events, so it adds no workspace event",
    mcp: true,
    allowedOrigins: ["person"],
    description: "Answer a question that one of your owner's sessions asked a person, when the person you work for has told you what to say. Only for questions: approving a tool or a plan is a person's decision, so ask the person or give them the session's url. Give the session by name or id, and request_id when it has more than one open request. Never guess an answer.",
    input: z.object({
      session_id: z.string().min(1).max(200).describe("A session id, or the name of a session you started or of a teammate (a session started by the same parent). parent or lead is the session that started you."),
      request_id: z.string().max(100).optional().describe("The open request to answer. Optional when the session has only one."),
      answer: z.string().min(1).max(2_000).optional().describe("The answer in words, for a request with one question."),
      answers: z.record(z.string(), z.union([z.string().max(2_000), z.array(z.string().max(2_000)).max(20)])).optional().describe("Answers by question key, for a request with several questions or choices."),
      decline: z.boolean().optional().describe("Skip the question without answering it."),
    }),
    auditArguments: (input) => ({ ...input, answer: input.answer?.slice(0, AUDIT_TEXT_CHARS), answers: input.answers ? "[redacted]" : undefined }),
    handler: ({ input, caller }) => controlled(async () => (await sessionControl()).answer(controlCaller(caller, "sessions.answer"), {
      sessionId: input.session_id, requestId: input.request_id, answer: input.answer, answers: input.answers, decline: input.decline,
    })),
  });

  return [list, read, start, send, inspect, interrupt, watch, answer];
}
