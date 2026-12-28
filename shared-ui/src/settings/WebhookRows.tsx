"use client";

import { MAX_ROOM_NAME_CHARS, type CreatedRoomWebhook, type RoomWebhookSummary } from "draft-core/rooms";
import { useCallback, useEffect, useRef, useState } from "react";
import { SkeletonLines } from "../loading/Skeleton";
import { Select } from "../controls/Select";
import { CopyButton, CopyableCmd } from "../onboarding/components";
import { relativeTime } from "../relative-time";
import { SettingsRow } from "./SettingsRow";
import { webhookSetupPrompt } from "./webhook-prompt";
import type { WebhooksApi, WebhooksOverview } from "./webhooks-api";

const curlExample = ({ url, secret }: CreatedRoomWebhook) =>
  `curl -X POST ${url} -H "Authorization: Bearer ${secret}" -H "Content-Type: application/json" -d '{"text":"Hello from my server"}'`;

function Created({ webhook, onDone }: { webhook: CreatedRoomWebhook; onDone: () => void }) {
  const prompt = webhookSetupPrompt(webhook);
  return (
    <div className="ui-webhook__block ui-webhook__panel" role="status">
      <p><strong>Connect your server now.</strong> <span className="ui-muted">The secret is not shown again.</span></p>
      <p className="ui-muted">Using a coding agent? Paste this prompt into it, in your server&apos;s code. It includes the URL and secret.</p>
      <div><CopyButton text={prompt} label="Copy prompt" /></div>
      <details className="ui-webhook__details">
        <summary>See prompt</summary>
        <pre className="ui-prompt">{prompt}</pre>
      </details>
      <p className="ui-muted">Or add these to your server yourself.</p>
      <span className="ui-muted">URL</span>
      <CopyableCmd cmd={webhook.url} />
      <span className="ui-muted">Secret</span>
      <CopyableCmd cmd={webhook.secret} />
      <span className="ui-muted">Test it</span>
      <CopyableCmd cmd={curlExample(webhook)} />
      <div className="ui-webhook__actions"><button type="button" autoFocus className="ui-btn" onClick={onDone}>Done</button></div>
    </div>
  );
}

function NewWebhook({ channels, onCreate, onCancel }: { channels: WebhooksOverview["channels"]; onCreate: (input: { roomId: string; name: string }) => Promise<void>; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [roomId, setRoomId] = useState(channels[0]!.id);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function submit() {
    if (busy || !name.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      await onCreate({ roomId, name: name.trim() });
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }
  return (
    <form className="ui-webhook__block ui-webhook__panel" onSubmit={(event) => { event.preventDefault(); void submit(); }} onKeyDown={(event) => { if (event.key === "Escape" && !busy && !event.currentTarget.querySelector('[aria-expanded="true"]')) onCancel(); }}>
      <label>Name
        <input autoFocus className="ui-input" value={name} maxLength={MAX_ROOM_NAME_CHARS} placeholder="e.g. Analysis server" onChange={(event) => setName(event.target.value)} />
        <span className="ui-muted">Shown as the author of its messages.</span>
      </label>
      <div className="ui-webhook__field">
        Channel
        <Select label="Channel" value={roomId} disabled={busy} options={channels.map((channel) => ({ value: channel.id, label: `# ${channel.name}` }))} onChange={setRoomId} />
      </div>
      {failed && <p className="ui-error" role="alert">Could not create the webhook. Try again.</p>}
      <div className="ui-webhook__actions">
        <button type="button" className="ui-btn" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="submit" className="ui-btn ui-btn--primary" disabled={busy || !name.trim()}>{busy ? "Creating…" : "Create"}</button>
      </div>
    </form>
  );
}

function WebhookRow({ webhook, onRevoke }: { webhook: RoomWebhookSummary; onRevoke: () => Promise<void> }) {
  const [state, setState] = useState<"idle" | "confirm" | "busy" | "failed">("idle");
  // Set once the person backs out, so focus goes back to the button they came from.
  const [backedOut, setBackedOut] = useState(false);
  const used = webhook.lastUsedAt ? `Last used ${relativeTime(webhook.lastUsedAt)}` : "Never used";
  async function revoke() {
    setState("busy");
    try {
      await onRevoke();
    } catch {
      setState("failed");
    }
  }
  return (
    <li>
      <SettingsRow
        label={`${webhook.name} → #${webhook.channel}`}
        helper={state === "confirm" ? "Its server will no longer be able to post." : state === "failed" ? "Could not revoke it. Try again." : `${used}${webhook.createdBy ? ` · Made by ${webhook.createdBy}` : ""}`}
        control={state === "confirm" || state === "busy" ? (
          <span className="ui-webhook__actions">
            <button type="button" autoFocus className="ui-btn" disabled={state === "busy"} onClick={() => { setBackedOut(true); setState("idle"); }}>Cancel</button>
            <button type="button" className="ui-btn ui-btn--danger" disabled={state === "busy"} onClick={() => void revoke()}>{state === "busy" ? "Revoking…" : `Revoke ${webhook.name}`}</button>
          </span>
        ) : <button type="button" autoFocus={backedOut} className="ui-btn" onClick={() => setState("confirm")}>Revoke</button>}
      />
      <div className="ui-webhook__block"><CopyableCmd cmd={webhook.url} /></div>
    </li>
  );
}

/** Renders list items; place inside a `ui-rows` list. */
export function WebhookRows({ api }: { api: WebhooksApi }) {
  const [overview, setOverview] = useState<WebhooksOverview | "loading" | "error">("loading");
  const [adding, setAdding] = useState(false);
  const [created, setCreated] = useState<CreatedRoomWebhook | null>(null);

  const load = useCallback(async () => {
    try {
      setOverview(await api.load());
    } catch {
      // A failed refresh keeps what is on screen.
      setOverview((held) => (typeof held === "string" ? "error" : held));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);

  const trigger = useRef<HTMLButtonElement>(null);
  const open = adding || created !== null;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) trigger.current?.focus();
    wasOpen.current = open;
  }, [open]);

  const data = typeof overview === "string" ? null : overview;
  const helper = overview === "error" ? "Could not load webhooks."
    : data?.channels.length === 0 ? "Create a channel first. A webhook posts into a channel." : "For your own server or app. Create a webhook, add its URL and secret to your code, and what it sends appears in the channel. Your coding agent can do the setup.";

  return (
    <>
      <li>
        <SettingsRow
          label="Post automated messages via incoming webhook"
          helper={helper}
          control={overview === "error" ? <button type="button" className="ui-btn" onClick={() => { setOverview("loading"); void load(); }}>Try again</button>
            : data && data.channels.length > 0 && !open ? <button ref={trigger} type="button" className="ui-btn" onClick={() => setAdding(true)}>New webhook</button> : null}
        />
        {overview === "loading" && <SkeletonLines label="Loading webhooks" lines={2} className="ui-webhook__block" />}
        {adding && data && (
          <NewWebhook channels={data.channels} onCancel={() => setAdding(false)} onCreate={async (input) => {
            setCreated(await api.create(input));
            setAdding(false);
            void load();
          }} />
        )}
        {created && <Created webhook={created} onDone={() => setCreated(null)} />}
      </li>
      {data?.webhooks.map((webhook) => (
        <WebhookRow key={webhook.id} webhook={webhook} onRevoke={async () => { await api.revoke(webhook.id); await load(); }} />
      ))}
    </>
  );
}
