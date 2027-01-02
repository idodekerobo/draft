import { ROOM_NOTIFY_LEVELS } from "draft-core/push";
import { MAX_FILES_PER_ROOM_MESSAGE, MAX_MENTIONS_PER_MESSAGE, MAX_ROOM_MESSAGE_CHARS, MAX_ROOM_NAME_CHARS, ROOM_ERRORS, type RoomRead } from "draft-core/rooms";
import { z } from "zod";
import { withAuth } from "../auth/withAuth";
import { assertWorkspaceAccess } from "../auth/workspace-access";
import { serviceClient } from "../db/client";
import { recordRouteError } from "../errors/route-error";
import { isEmoji } from "../rooms/emoji";
import { RoomFileError, completeRoomFile, createRoomFile, roomFileUrls } from "../rooms/files";
import { createRoomWebhook, listRoomWebhooks, listWebhookChannels, revokeRoomWebhook } from "../rooms/webhooks";
import { RoomError, assertRoomReader, createRoom, editMessage, getRoom, listRooms, markRead, postMessage, readMessages, readThread, setReaction, setRoomNotifyLevel, workspacePeople } from "../rooms/service";
import { readBody } from "./sessions-live-shared";

type Params<P extends string> = Bun.BunRequest<P>;
const refuse = (error: string, status: number) => Response.json({ ok: false, error }, { status });

/** Checks workspace access, runs the handler, and turns known refusals into their status. Anything else is recorded. */
function roomRoute<P extends `/workspaces/:id/rooms${string}`>(code: string, handler: (req: Params<P>, workspaceId: string, userId: string) => Promise<Response>) {
  return withAuth<Params<P>>(async (req, caller) => {
    const workspaceId = (req.params as unknown as { id: string }).id;
    const denied = await assertWorkspaceAccess(workspaceId, caller.userId);
    if (denied) return denied;
    try {
      return await handler(req, workspaceId, caller.userId);
    } catch (error) {
      if (error instanceof RoomError) return refuse(error.code, ROOM_ERRORS[error.code]);
      if (error instanceof RoomFileError) return refuse(error.code, error.status);
      recordRouteError({ workspaceId, operation: "read", errorCode: code, error });
      return refuse(code, 500);
    }
  });
}

/** The parsed body, or the response that says what is wrong with it. */
async function parse<S extends z.ZodType>(req: Request, schema: S): Promise<{ ok: true; input: z.output<S> } | { ok: false; response: Response }> {
  const read = await readBody(req);
  if (!read.ok) return read;
  const parsed = schema.safeParse(read.body);
  return parsed.success ? { ok: true, input: parsed.data } : { ok: false, response: refuse("invalid_body", 400) };
}

const uuid = z.string().uuid();
const isId = (value: string) => uuid.safeParse(value).success;

export const LIST = roomRoute<"/workspaces/:id/rooms">("rooms_list_failed", async (_req, workspaceId, userId) => {
  const [rooms, people] = await Promise.all([listRooms(serviceClient, workspaceId, userId), workspacePeople(serviceClient, workspaceId)]);
  return Response.json({ ok: true, rooms, people });
});

const createBody = z.object({ kind: z.enum(["channel", "dm"]), name: z.string().trim().max(MAX_ROOM_NAME_CHARS).nullish(), memberIds: z.array(uuid).max(50).default([]) });
export const CREATE = roomRoute<"/workspaces/:id/rooms">("room_create_failed", async (req, workspaceId, userId) => {
  const body = await parse(req, createBody);
  if (!body.ok) return body.response;
  const { room } = await createRoom(serviceClient, { workspaceId, userId, kind: body.input.kind, name: body.input.name ?? null, memberIds: body.input.memberIds });
  return Response.json({ ok: true, room }, { status: 201 });
});

export const GET = roomRoute<"/workspaces/:id/rooms/:roomId">("room_read_failed", async (req, workspaceId, userId) => {
  if (!isId(req.params.roomId)) return refuse("room_not_found", 404);
  return Response.json({ ok: true, room: await getRoom(serviceClient, workspaceId, userId, req.params.roomId) });
});

const readsBody = z.object({ reads: z.array(z.object({ roomId: uuid, threadRootId: uuid.optional(), seq: z.number().int().min(0) })).min(1).max(100) });
export const READ = roomRoute<"/workspaces/:id/rooms/read">("rooms_mark_read_failed", async (req, workspaceId, userId) => {
  const body = await parse(req, readsBody);
  if (!body.ok) return body.response;
  await markRead(serviceClient, { workspaceId, userId, reads: body.input.reads as RoomRead[] });
  return Response.json({ ok: true });
});

export const MESSAGES = roomRoute<"/workspaces/:id/rooms/:roomId/messages">("room_messages_failed", async (req, workspaceId, userId) => {
  const { roomId } = req.params;
  if (!isId(roomId)) return refuse("room_not_found", 404);
  const before = Number(new URL(req.url).searchParams.get("before"));
  return Response.json({ ok: true, messages: await readMessages(serviceClient, { workspaceId, userId, roomId, ...(Number.isSafeInteger(before) && before > 0 ? { beforeSeq: before } : {}) }) });
});

const mentions = z.array(uuid).max(MAX_MENTIONS_PER_MESSAGE);
const postBody = z.object({ mentionedUserIds: mentions.optional(),  id: uuid, body: z.string().max(MAX_ROOM_MESSAGE_CHARS), threadRootId: uuid.nullish(), fileIds: z.array(uuid).max(MAX_FILES_PER_ROOM_MESSAGE).default([]) });
export const POST = roomRoute<"/workspaces/:id/rooms/:roomId/messages">("room_post_failed", async (req, workspaceId, userId) => {
  const { roomId } = req.params;
  if (!isId(roomId)) return refuse("room_not_found", 404);
  const body = await parse(req, postBody);
  if (!body.ok) return body.response;
  const { id, threadRootId, fileIds, mentionedUserIds } = body.input;
  const message = await postMessage(serviceClient, { id, workspaceId, roomId, authorKind: "person", authorUserId: userId, threadRootId, body: body.input.body, fileIds, mentionedUserIds });
  return Response.json({ ok: true, message }, { status: 201 });
});

const editBody = z.object({ body: z.string().max(MAX_ROOM_MESSAGE_CHARS), mentionedUserIds: mentions.optional() });
export const EDIT = roomRoute<"/workspaces/:id/rooms/:roomId/messages/:messageId">("room_edit_failed", async (req, workspaceId, userId) => {
  const { roomId, messageId } = req.params;
  if (!isId(roomId) || !isId(messageId)) return refuse("message_not_found", 404);
  const body = await parse(req, editBody);
  if (!body.ok) return body.response;
  await assertRoomReader(serviceClient, workspaceId, userId, roomId);
  return Response.json({ ok: true, message: await editMessage(serviceClient, { roomId, messageId, userId, body: body.input.body, mentionedUserIds: body.input.mentionedUserIds }) });
});

const reactionBody = z.object({ emoji: z.string().max(32).refine(isEmoji), on: z.boolean() });
export const REACT = roomRoute<"/workspaces/:id/rooms/:roomId/messages/:messageId/reactions">("room_reaction_failed", async (req, workspaceId, userId) => {
  const { roomId, messageId } = req.params;
  if (!isId(roomId) || !isId(messageId)) return refuse("message_not_found", 404);
  const body = await parse(req, reactionBody);
  if (!body.ok) return body.response;
  await assertRoomReader(serviceClient, workspaceId, userId, roomId);
  return Response.json({ ok: true, message: await setReaction(serviceClient, { roomId, messageId, userId, actorKind: "person", ...body.input }) });
});

export const REPLIES = roomRoute<"/workspaces/:id/rooms/:roomId/messages/:messageId/replies">("room_replies_failed", async (req, workspaceId, userId) => {
  const { roomId, messageId } = req.params;
  if (!isId(roomId) || !isId(messageId)) return refuse("message_not_found", 404);
  return Response.json({ ok: true, replies: await readThread(serviceClient, { workspaceId, userId, roomId, rootId: messageId }) });
});

const fileBody = z.object({ name: z.string().min(1).max(255), size: z.number().int().positive() });
export const FILE_CREATE = roomRoute<"/workspaces/:id/rooms/:roomId/files">("room_file_create_failed", async (req, workspaceId, userId) => {
  const { roomId } = req.params;
  if (!isId(roomId)) return refuse("room_not_found", 404);
  const body = await parse(req, fileBody);
  if (!body.ok) return body.response;
  await assertRoomReader(serviceClient, workspaceId, userId, roomId);
  const made = await createRoomFile(serviceClient, { workspaceId, roomId, uploader: { userId, runId: null }, name: body.input.name, sizeBytes: body.input.size });
  return Response.json({ ok: true, ...made }, { status: 201 });
});

export const FILE_COMPLETE = roomRoute<"/workspaces/:id/rooms/:roomId/files/:fileId/complete">("room_file_complete_failed", async (req, workspaceId, userId) => {
  const { roomId, fileId } = req.params;
  if (!isId(roomId) || !isId(fileId)) return refuse("file_not_found", 404);
  await assertRoomReader(serviceClient, workspaceId, userId, roomId);
  return Response.json({ ok: true, file: await completeRoomFile(serviceClient, { workspaceId, roomId, fileId, uploader: { userId, runId: null } }) });
});

const urlsBody = z.object({ fileIds: z.array(uuid).min(1).max(100) });
export const FILE_URLS = roomRoute<"/workspaces/:id/rooms/file-urls">("room_file_urls_failed", async (req, workspaceId, userId) => {
  const body = await parse(req, urlsBody);
  if (!body.ok) return body.response;
  return Response.json({ ok: true, urls: await roomFileUrls(serviceClient, { workspaceId, userId, fileIds: body.input.fileIds }) });
});

export const WEBHOOKS = roomRoute<"/workspaces/:id/rooms/webhooks">("room_webhooks_list_failed", async (_req, workspaceId) => {
  const [webhooks, channels] = await Promise.all([listRoomWebhooks(serviceClient, workspaceId), listWebhookChannels(serviceClient, workspaceId)]);
  return Response.json({ ok: true, webhooks, channels });
});

const webhookBody = z.object({ roomId: uuid, name: z.string().trim().min(1).max(MAX_ROOM_NAME_CHARS) });
export const WEBHOOK_CREATE = roomRoute<"/workspaces/:id/rooms/webhooks">("room_webhook_create_failed", async (req, workspaceId, userId) => {
  const body = await parse(req, webhookBody);
  if (!body.ok) return body.response;
  const webhook = await createRoomWebhook(serviceClient, { workspaceId, roomId: body.input.roomId, name: body.input.name, createdByUserId: userId });
  return Response.json({ ok: true, webhook }, { status: 201 });
});

export const WEBHOOK_REVOKE = roomRoute<"/workspaces/:id/rooms/webhooks/:webhookId/revoke">("room_webhook_revoke_failed", async (req, workspaceId) => {
  if (!isId(req.params.webhookId)) return refuse("webhook_not_found", 404);
  await revokeRoomWebhook(serviceClient, req.params.webhookId, workspaceId);
  return Response.json({ ok: true });
});

const notifyLevelBody = z.object({ level: z.enum(ROOM_NOTIFY_LEVELS).nullable() });
export const NOTIFY_LEVEL = roomRoute<"/workspaces/:id/rooms/:roomId/notify-level">("room_notify_level_failed", async (req, workspaceId, userId) => {
  const { roomId } = req.params;
  if (!isId(roomId)) return refuse("room_not_found", 404);
  const body = await parse(req, notifyLevelBody);
  if (!body.ok) return body.response;
  await setRoomNotifyLevel(serviceClient, { workspaceId, userId, roomId, level: body.input.level });
  return Response.json({ ok: true });
});
