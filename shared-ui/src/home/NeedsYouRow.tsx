"use client";

import { useEffect, useRef, useState } from "react";
import type { NeedsYouRow as Row } from "./types";

export interface RowHandlers {
  busy: boolean;
  onAnswer: (notificationId: string, text: string) => void;
  onDone: (notificationId: string) => void;
  onDecide: (personId: string, rowId: string, decision: "approve" | "reject") => void;
  onNotMine: (notificationId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenRun: (runId: string) => void;
  onOpenConnections: () => void;
}

/** Display name and why to reconnect, per connection provider. An unknown provider gets a generic line. */
const CONNECTION_COPY: Record<string, { name: string; detail: string }> = {
  fireflies: { name: "Fireflies", detail: "Reconnect it so new meetings keep coming in." },
  granola: { name: "Granola", detail: "Reconnect it so new meetings keep coming in." },
  slack: { name: "Slack", detail: "Reconnect it so new messages keep coming in." },
  gmail: { name: "Gmail", detail: "Reconnect it so new emails can be read." },
  google_drive: { name: "Google Drive", detail: "Reconnect it so new files keep syncing." },
};

function label(row: Row): { tag: string; text: string; detail?: string } {
  switch (row.kind) {
    case "approval": return { tag: "Approval", text: `${row.title ?? "A session"} is waiting for ${row.openCount === 1 ? "an approval" : `${row.openCount} approvals`}` };
    case "input_request": return { tag: "Question", text: row.question };
    case "connection_attention": {
      const known = CONNECTION_COPY[row.provider];
      const name = known?.name ?? `${row.provider.charAt(0).toUpperCase()}${row.provider.slice(1)}`;
      return { tag: "Reconnect", text: `${name} stopped working`, detail: known?.detail ?? "Reconnect it to keep it working." };
    }
    case "failed_delivery": return { tag: "Failed send", text: `${row.channel === "email" ? "Email" : row.channel} to someone failed: ${row.subject}` };
    case "notification": {
      const { notification } = row;
      const tag = notification.type === "question" ? "Question" : notification.type === "todo_routed" ? "To-do" : notification.type === "identity_proposed" ? "Teammate" : notification.type === "todo_reassign" ? "Reassign" : notification.type === "connection_attention" ? "Reconnect" : notification.type === "run_failed" ? "Failed run" : "Action";
      return { tag, text: notification.subject, detail: notification.text };
    }
  }
}

/** One thing that needs the person, with the actions that fit its kind. */
export function NeedsYouRow({ row, handlers, highlighted = false, leaving = false, fresh = false }: { row: Row; handlers: RowHandlers; highlighted?: boolean; leaving?: boolean; fresh?: boolean }) {
  const { tag, text, detail } = label(row);
  const { busy } = handlers;
  // Fixed by saving the login again, which closes the notice, so it has Reconnect and no Done.
  const isLoginNotice = row.kind === "notification" && row.notification.type === "connection_attention" && row.notification.refType === "credential";
  const isRunNotice = row.kind === "notification" && row.notification.type === "run_failed" && row.notification.refType === "agent_run" && Boolean(row.notification.refId);
  const element = useRef<HTMLLIElement>(null);
  const [answerText, setAnswerText] = useState("");
  const isQuestion = row.kind === "notification" && row.notification.type === "question";
  useEffect(() => {
    if (highlighted) element.current?.scrollIntoView?.({ block: "nearest" });
  }, [highlighted]);
  // CSS cannot animate to height auto, so the row's height is pinned and then set to 0.
  useEffect(() => {
    const el = element.current;
    if (!leaving || !el) return;
    el.style.height = `${el.offsetHeight}px`;
    const frame = requestAnimationFrame(() => { el.style.height = "0px"; });
    return () => cancelAnimationFrame(frame);
  }, [leaving]);
  return (
    <li ref={element} className={`ui-home-row${leaving ? " ui-home-row--leaving" : ""}`} data-kind={row.kind} aria-current={highlighted ? "true" : undefined} data-highlighted={highlighted ? "true" : undefined}>
      <span className="ui-home-row__tag">{tag}</span>
      <div className="ui-home-row__text">
        <span className="ui-home-row__title">{text}{fresh && <span className="ui-home-row__fresh">Updated just now</span>}</span>
        {detail && <span className="ui-home-row__detail">{detail}</span>}
      </div>
      {isQuestion && row.kind === "notification" && (
        <form className="ui-home-row__answer" onSubmit={(event) => { event.preventDefault(); if (answerText.trim()) handlers.onAnswer(row.notification.id, answerText.trim()); }}>
          <textarea className="ui-input" rows={2} maxLength={2000} value={answerText} onChange={(event) => setAnswerText(event.target.value)} disabled={busy} aria-label={`Your answer: ${row.notification.subject}`} placeholder="Your answer" />
          <button type="submit" className="ui-btn ui-btn--primary" disabled={busy || !answerText.trim()} aria-busy={busy}>{busy ? "Saving…" : "Send answer"}</button>
        </form>
      )}
      <div className="ui-home-row__actions">
        {isQuestion && row.kind === "notification" && (
          <button type="button" className="ui-link" disabled={busy} aria-label={`Not mine: ${row.notification.subject}`} onClick={() => handlers.onNotMine(row.notification.id)}>Not mine</button>
        )}
        {row.kind === "notification" && row.notification.type === "todo_routed" && (
          <>
            <button type="button" className="ui-btn ui-btn--primary" disabled={busy} aria-busy={busy} aria-label={`Done: ${row.notification.subject}`} onClick={() => handlers.onDone(row.notification.id)}>{busy ? "Saving…" : "Done"}</button>
            <button type="button" className="ui-link" disabled={busy} aria-label={`Not mine: ${row.notification.subject}`} onClick={() => handlers.onNotMine(row.notification.id)}>Not mine</button>
          </>
        )}
        {row.kind === "notification" && row.notification.type === "identity_proposed" && row.notification.refType === "person" && row.notification.refId && (
          <>
            <button type="button" className="ui-btn ui-btn--primary" disabled={busy} aria-busy={busy} aria-label={`Approve: ${row.notification.subject}`} onClick={() => handlers.onDecide(row.notification.refId!, row.notification.id, "approve")}>{busy ? "Saving…" : "Approve"}</button>
            <button type="button" className="ui-link" disabled={busy} aria-label={`Reject: ${row.notification.subject}`} onClick={() => handlers.onDecide(row.notification.refId!, row.notification.id, "reject")}>Reject</button>
          </>
        )}
        {isRunNotice && row.kind === "notification" && (
          <>
            <button type="button" className="ui-btn ui-btn--primary" onClick={() => handlers.onOpenRun(row.notification.refId!)}>View run</button>
            <button type="button" className="ui-link" disabled={busy} aria-label={`Done: ${row.notification.subject}`} onClick={() => handlers.onDone(row.notification.id)}>Done</button>
          </>
        )}
        {isLoginNotice && <button type="button" className="ui-btn ui-btn--primary" onClick={handlers.onOpenConnections}>Reconnect</button>}
        {row.kind === "notification" && !isLoginNotice && !isRunNotice && row.notification.type !== "todo_routed" && row.notification.type !== "question" && !(row.notification.type === "identity_proposed" && row.notification.refType === "person") && (
          <button type="button" className="ui-btn ui-btn--primary" disabled={busy} aria-busy={busy} aria-label={`Done: ${row.notification.subject}`} onClick={() => handlers.onDone(row.notification.id)}>{busy ? "Saving…" : "Done"}</button>
        )}
        {row.kind === "approval" && <button type="button" className="ui-btn ui-btn--primary" onClick={() => handlers.onOpenSession(row.sessionId)}>Review</button>}
        {row.kind === "input_request" && <button type="button" className="ui-btn ui-btn--primary" onClick={() => handlers.onOpenRun(row.runId)}>Answer</button>}
        {row.kind === "connection_attention" && <button type="button" className="ui-btn ui-btn--primary" onClick={handlers.onOpenConnections}>Reconnect</button>}
      </div>
    </li>
  );
}
