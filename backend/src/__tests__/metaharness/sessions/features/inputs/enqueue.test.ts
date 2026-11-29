import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { enqueueSessionMessage } from "../../../../../metaharness/sessions/features/inputs/enqueue";
import { fakeClient, fakeDb } from "../../../../routines/fake-client";

function setup() {
  const row = { id: randomUUID(), workspace_id: randomUUID(), session_id: randomUUID(), author_user_id: randomUUID(), kind: "message", state: "queued", session_status: "sleeping", execution_target: "sandbox", payload: { text: "plan", steer: true } };
  const db = fakeDb({ session_inputs: [], sessions: [{ id: row.session_id, workspace_id: row.workspace_id, status: "sleeping", execution_target: "sandbox" }] });
  db.rpcs.create_session_input_with_id = () => ({ data: row });
  const client = fakeClient(db);
  const send = (text = "plan") => enqueueSessionMessage(client, row.workspace_id, row.session_id, row.author_user_id, text, row.id);
  return { row, db, client, send };
}

describe("message enqueue fast path", () => {
  it("uses one RPC and no preceding lookup for a new send", async () => {
    const t = setup();
    t.client.from = (() => { throw new Error("No read on successful admission"); }) as unknown as SupabaseClient["from"];
    expect((await t.send()).id).toBe(t.row.id);
    expect(t.db.rpcCalls).toHaveLength(1);
  });

  it("reads back an uncertain commit or duplicate without comparing mutable steering", async () => {
    const t = setup();
    t.db.rpcs.create_session_input_with_id = () => {
      t.db.tables.session_inputs!.push(t.row);
      return { error: { message: "connection lost" } };
    };
    expect((await t.send()).id).toBe(t.row.id);
    expect(t.db.tables.session_inputs).toHaveLength(1);
  });

  it("recognizes a committed retry even if the queue is now full", async () => {
    const t = setup();
    t.db.tables.session_inputs!.push(t.row);
    t.client.from = (() => { throw new Error("Duplicate retry must be resolved by the RPC"); }) as unknown as SupabaseClient["from"];
    expect((await t.send()).id).toBe(t.row.id);
  });

  it("rejects an existing UUID with different text or author", async () => {
    const t = setup();
    t.db.tables.session_inputs!.push(t.row);
    t.db.rpcs.create_session_input_with_id = () => ({ error: { message: "input_request_conflict" } });
    await expect(t.send("changed")).rejects.toThrow("input_request_conflict");
    t.row.author_user_id = randomUUID();
    await expect(enqueueSessionMessage(t.client, t.row.workspace_id, t.row.session_id, randomUUID(), "plan", t.row.id)).rejects.toThrow("input_request_conflict");
  });

  it("preserves refusal if the insert did not commit", async () => {
    const t = setup();
    t.db.rpcs.create_session_input_with_id = () => ({ error: { message: "queue_too_large" } });
    await expect(t.send()).rejects.toThrow("queue_too_large");
  });
});
