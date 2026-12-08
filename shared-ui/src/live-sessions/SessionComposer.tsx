"use client";

import { MAX_INPUT_CHARS, normalizeInputText, messageLength, validateSessionMessage, type AttachmentInfo, type LiveSessionErrorCode } from "draft-core/live-sessions";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AttachmentTiles } from "./AttachmentTiles";
import { useAttachInputs } from "./attach-inputs";
import { clearDraft, hasDraft, prependToDraft, useDraft } from "./drafts";
import { inputStatusLine, type HostWait } from "./input-status";
import { submitOnEnter, useAutoGrow } from "./message-box";
import type { AttachmentsState } from "./useAttachments";
import type { SessionInputsState } from "./useSessionInputs";
import { useTypeToFocus } from "./useTypeToFocus";

const STATUS_TICK_MS = 30_000;

const SEND_ERRORS: Partial<Record<LiveSessionErrorCode, string>> = {
  session_ended: "This session has ended.",
  queue_full: "Too many messages are waiting. Try again soon.",
  message_too_long: "This message exceeds Draft’s message limit. Shorten it and try again.",
  queue_too_large: "Too much text is waiting. Try again after the queued messages are delivered.",
  body_too_large: "This message is too large to send. Shorten it and try again.",
  too_many_attachments: "Too many files. Remove some and try again.",
  attachment_not_found: "A file is no longer available. Remove it and add it again.",
  attachment_not_ready: "A file is still uploading. Try again in a moment.",
  attachments_unsupported: "This session can't take files.",
};

const ACTION_ERRORS: Partial<Record<string, string>> = {
  session_ended: "This session has ended, so this message can't be sent.",
  owner_must_resume: "This session has ended. Ask its owner to resume it, then resend.",
  session_not_resumable: "This session's disk is gone, so it can't be resumed. Start a new session.",
  session_busy: "This session is still shutting down. Try again in a moment.",
  input_not_actionable: "This message can no longer be resent or dismissed.",
};

/** "This session has ended", with Resume where the owner can continue it. */
function EndedNote({ onResume, pending = false, failure, retryable = true }: { onResume?: () => Promise<void>; pending?: boolean; failure?: string | null; retryable?: boolean }) {
  const [localPending, setResuming] = useState(false);
  const resuming = pending || localPending;
  const [error, setError] = useState<string | null>(null);

  async function resume() {
    if (!onResume || resuming) return;
    setResuming(true);
    setError(null);
    try {
      await onResume();
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "Could not resume the session.");
    } finally {
      setResuming(false);
    }
  }

  return (
    <>
      <p className="ui-muted">
        {resuming ? "Resuming this session…" : "This session has ended."}
        {onResume && (
          <>
            {" "}
            <button type="button" className="ui-link" disabled={resuming} onClick={() => void resume()}>{resuming ? "Resuming…" : failure || error ? retryable ? "Retry resume" : "Resume after fixing" : "Resume"}</button>
          </>
        )}
      </p>
      {(failure || error) && !resuming && <p className="ui-error" role="alert">{failure || error}</p>}
    </>
  );
}

export function SessionComposer({
  sessionId,
  inputs,
  send,
  act,
  ownerName,
  ended,
  resuming = false,
  resumeFailure,
  resumeRetryable = true,
  preserveDraft = false,
  hostWait = false,
  autoFocus = false,
  onEmptyEscape,
  onResume,
  modeControl,
  agentControl,
  placeholder,
  onStop,
  stopping = false,
  onCycleMode,
  sleeping = false,
  attachments,
}: Omit<SessionInputsState, "send"> & { send(text: string, attachments?: AttachmentInfo[]): Promise<void>; attachments?: AttachmentsState; sessionId: string; ownerName: string; ended: boolean; resuming?: boolean; resumeFailure?: string | null; resumeRetryable?: boolean; preserveDraft?: boolean; hostWait?: HostWait; sleeping?: boolean; autoFocus?: boolean; onEmptyEscape?: () => void; onResume?: () => Promise<void>; modeControl?: ReactNode; agentControl?: ReactNode; placeholder?: string; onStop?: () => void; stopping?: boolean; onCycleMode?: () => void }) {
  const inputLimit = MAX_INPUT_CHARS;
  const [text, setText] = useDraft(sessionId);
  const inputLength = messageLength(normalizeInputText(text).trim());
  const [error, setError] = useState<string | null>(null);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const attach = useAttachInputs(attachments);
  const sendingFiles = useRef(false);
  useAutoGrow(inputRef, text);
  useTypeToFocus(inputRef, !ended);

  useEffect(() => {
    if (ended && !preserveDraft) clearDraft(sessionId);
  }, [ended, sessionId, preserveDraft]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), STATUS_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const message = text.trim();
    const files = attachments?.ready ?? [];
    if (!message && files.length === 0) return;
    if (attachments && (attachments.busy || attachments.failed)) return;
    const checked = message ? validateSessionMessage(message, inputLimit) : { ok: true as const, text: "" };
    if (!checked.ok) { setError("This message exceeds this session’s limit."); return; }
    if (files.length > 0) {
      // The files stay until the send works, so a second press must not send them again.
      if (sendingFiles.current) return;
      sendingFiles.current = true;
    }
    setError(null);
    setText("");
    try {
      await (files.length > 0 ? send(checked.text, files) : send(checked.text));
      if (files.length > 0) attachments?.clear();
    } catch (failure) {
      if (!hasDraft(sessionId)) setText(message);
      else prependToDraft(sessionId, [message]);
      const code = failure instanceof Error ? failure.message : "";
      setError(SEND_ERRORS[code as LiveSessionErrorCode] ?? "Could not send. Try again.");
    } finally {
      sendingFiles.current = false;
    }
  }

  async function actOn(inputId: string, action: "resend" | "dismiss") {
    setActionErrors(({ [inputId]: _, ...rest }) => rest);
    try {
      await act(inputId, action);
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : "";
      const fallback = action === "resend" ? "Could not resend. Try again." : "Could not dismiss. Try again.";
      setActionErrors((current) => ({ ...current, [inputId]: ACTION_ERRORS[code] ?? fallback }));
    }
  }

  return (
    <div className="ui-composer">
      {inputs.length > 0 && (
        <ul className="ui-composer__pending" aria-live="polite">
          {inputs.map((input) => (
            <li key={input.id} className="ui-composer__pending-item">
              <span className="ui-composer__author">{input.mine ? "You" : input.author_name}</span>
              <span className="ui-composer__text">{input.text}</span>
              {input.attachments && input.attachments.length > 0 && <span className="ui-muted">{input.attachments.length === 1 ? "1 file" : `${input.attachments.length} files`} attached</span>}
              <span className={input.state === "failed" ? "ui-error" : "ui-muted"}>{inputStatusLine(input, ownerName, now, hostWait)}</span>
              {input.mine && (input.state === "uncertain" || input.state === "failed") && (
                <span className="ui-composer__actions">
                  <button type="button" className="ui-link" onClick={() => void actOn(input.id, "resend")}>Resend</button>
                  <button type="button" className="ui-link" onClick={() => void actOn(input.id, "dismiss")}>Dismiss</button>
                </span>
              )}
              {actionErrors[input.id] && <span className="ui-error" role="alert">{actionErrors[input.id]}</span>}
            </li>
          ))}
        </ul>
      )}
      {ended ? (
        <EndedNote onResume={onResume} pending={resuming} failure={resumeFailure} retryable={resumeRetryable} />
      ) : (
        <>
        <form className="ui-composer__box" onSubmit={submit} {...attach.formProps}>
          {attachments && <AttachmentTiles items={attachments.items} onRemove={attachments.remove} onRetry={attachments.retry} onEmpty={() => inputRef.current?.focus()} />}
          {attachments?.failed && <p className="ui-muted ui-attach__hint">Remove the file that could not be attached to send.</p>}
          <div className="ui-composer__row">
          <label className="ui-visually-hidden" htmlFor="session-message">Message to {ownerName}'s session</label>
          <textarea
            ref={inputRef}
            id="session-message"
            className="ui-composer__input"
            rows={2}
            autoFocus={autoFocus}
            placeholder={sleeping ? "Send a message to wake this session." : (placeholder ?? `Message ${ownerName}'s session`)}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onPaste={attach.onPaste}
            onKeyDown={(event) => {
              if (event.key === "Tab" && event.shiftKey && onCycleMode && !event.nativeEvent.isComposing) {
                event.preventDefault();
                onCycleMode();
              } else if (event.key === "Escape" && !text && onEmptyEscape) onEmptyEscape();
              else submitOnEnter(() => void submit())(event);
            }}
          />
          <div className="ui-composer__footer">
            {agentControl}
            {onStop && (
              <button type="button" className="ui-btn" disabled={stopping} title="Stop (Esc in the message box)" onClick={onStop}>
                {stopping ? "Stopping…" : "Stop"}
              </button>
            )}
            {attach.picker}
            <button type="submit" className="ui-btn ui-btn--primary" disabled={(!text.trim() && !attachments?.ready.length) || inputLength > inputLimit || Boolean(attachments?.busy || attachments?.failed)}>
              Send
            </button>
          </div>
          </div>
        </form>
        {inputLength > inputLimit && <p className="ui-error" role="alert">Message is {(inputLength - inputLimit).toLocaleString()} characters over this session’s {inputLimit.toLocaleString()}-character limit.</p>}
        {modeControl && <div className="ui-composer__modes">{modeControl}</div>}
        </>
      )}
      {error && <p className="ui-error" role="alert">{error}</p>}
    </div>
  );
}
