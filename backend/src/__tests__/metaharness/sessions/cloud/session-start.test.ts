import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { MAX_INPUT_CHARS } from "draft-core/live-sessions";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSessionAndQueueFirstMessage, startFingerprint } from "../../../../metaharness/sessions/cloud/session-start";
import { fakeClient, fakeDb } from "../../../routines/fake-client";

function setup(created = true) {
  const fields = { id: randomUUID(), workspace_id: randomUUID(), owner_user_id: randomUUID(), host_id: "host", status: "starting" };
  const db = fakeDb();
  db.rpcs.create_interactive_session = () => ({ data: { session: fields, created } });
  const client = fakeClient(db);
  client.from = (() => { throw new Error("Admission must use one RPC, without separate table requests"); }) as unknown as SupabaseClient["from"];
  const fingerprint = startFingerprint(fields, "plan");
  const start = (text = "plan") => createSessionAndQueueFirstMessage(client, fields, text, fingerprint);
  return { db, fields, client, fingerprint, start };
}

describe("transactional session admission", () => {
  it("can reserve a session without queuing text while its first files upload", async () => {
    const t = setup();
    await createSessionAndQueueFirstMessage(t.client, t.fields, null, t.fingerprint);
    expect(t.db.rpcCalls).toEqual([{ name: "create_interactive_session", args: {
      p_session: t.fields, p_first_message: null, p_fingerprint: t.fingerprint,
    } }]);
  });
  it("validates/normalizes in TypeScript and admits session plus message with one RPC", async () => {
    const t = setup();
    const result = await t.start(" plan\r\nnext\u0000 ");
    expect(result.created).toBe(true);
    expect(result.session.id).toBe(t.fields.id);
    expect(t.db.rpcCalls).toEqual([{ name: "create_interactive_session", args: {
      p_session: t.fields, p_first_message: "plan\nnext", p_fingerprint: t.fingerprint,
    } }]);
  });

  it("returns the existing result on a retry without extra reads", async () => {
    const t = setup(false);
    expect((await t.start()).created).toBe(false);
    expect(t.db.rpcCalls).toHaveLength(1);
  });

  it("validates before touching the database", async () => {
    const t = setup();
    await expect(t.start("a".repeat(MAX_INPUT_CHARS + 1))).rejects.toThrow("message_too_long");
    await expect(t.start(" \n ")).rejects.toThrow("empty_message");
    expect(t.db.rpcCalls).toHaveLength(0);
  });

  it("preserves admission errors for the orchestrator's retry/failure handling", async () => {
    const t = setup();
    t.db.rpcs.create_interactive_session = () => ({ error: { message: "start_request_conflict" } });
    await expect(t.start()).rejects.toThrow("start_request_conflict");
    expect(t.db.rpcCalls).toHaveLength(1);
  });
});
