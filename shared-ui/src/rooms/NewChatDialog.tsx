"use client";

import { MAX_ROOM_NAME_CHARS, type Room, type RoomPerson } from "draft-core/rooms";
import { useState } from "react";
import { Dialog } from "../routines/Dialog";
import type { RoomsApi } from "./types";

const ERRORS: Record<string, string> = { name_taken: "A channel with that name exists already.", name_required: "Give it a name.", member_not_found: "One of those people is no longer in this workspace." };

export function NewChatDialog({ api, people, initialKind = "channel", onClose, onCreated }: { initialKind?: "channel" | "dm"; api: RoomsApi; people: RoomPerson[]; onClose: () => void; onCreated: (room: Room) => void }) {
  const [kind, setKind] = useState(initialKind);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const needsName = kind === "channel" || picked.length > 1;
  const canCreate = !busy && (!needsName || name.trim().length > 0) && (kind === "channel" || picked.length > 0);

  async function create() {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.create({ kind, name: needsName ? name.trim() : null, memberIds: kind === "dm" ? picked : [] }));
    } catch (failure) {
      setError(ERRORS[failure instanceof Error ? failure.message : ""] ?? "Could not create the chat. Try again.");
      setBusy(false);
    }
  }

  return (
    <Dialog titleId="new-chat-title" narrow busy={busy} onClose={onClose}>
      <form className="ui-new-chat" onSubmit={(event) => { event.preventDefault(); void create(); }}>
        <div className="ui-dialog__header"><h2 id="new-chat-title">New chat</h2></div>
        <div className="ui-segmented" role="group" aria-label="Kind of chat">
          {([["channel", "Channel"], ["dm", "People"]] as const).map(([id, label]) => (
            <button key={id} type="button" className={`ui-segmented__option${kind === id ? " ui-segmented__option--selected" : ""}`} aria-pressed={kind === id} onClick={() => { setKind(id); setError(null); }}>{label}</button>
          ))}
        </div>
        <p className="ui-muted">{kind === "channel" ? "Everyone in your workspace can read a channel." : "Only the people you pick can read this chat."}</p>
        {kind === "dm" && (people.length === 0 ? <p className="ui-muted">Invite a teammate first. You're the only person here.</p> : (
          <fieldset className="ui-new-chat__people">
            <legend>People</legend>
            {people.map((person) => (
              <label key={person.id}>
                <input type="checkbox" checked={picked.includes(person.id)} onChange={(event) => setPicked((held) => (event.target.checked ? [...held, person.id] : held.filter((id) => id !== person.id)))} />
                {person.name}
              </label>
            ))}
          </fieldset>
        ))}
        {needsName && (
          <label className="ui-new-chat__name">Name
            <input className="ui-input" value={name} maxLength={MAX_ROOM_NAME_CHARS} onChange={(event) => setName(event.target.value)} />
          </label>
        )}
        {error && <p className="ui-error" role="alert">{error}</p>}
        <div className="ui-new-chat__actions">
          <button type="button" className="ui-btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="ui-btn ui-btn--primary" disabled={!canCreate}>{busy ? "Creating…" : "Create"}</button>
        </div>
      </form>
    </Dialog>
  );
}
