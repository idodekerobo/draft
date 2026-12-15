import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { countRowMount, startFlickerProbe, trace } from "./latency-trace";
import { AgentPanel } from "./agent-transcript";
import { Disclosure } from "./view-state";
import { cachedMarkdown } from "./markdown-cache";
import { Prose } from "./Prose";
import { AttachmentChips } from "./AttachmentChips";
import { LiveText } from "./LiveText";
import { MessageActions } from "./MessageActions";
import { messageDomId } from "./share-links";
import { isPromptBlock } from "draft-core/live-sessions";
import { inputStatusLine, isBlocked } from "./input-status";
import { approvalOutcome, delegatedStatus, isMine, oneLine, splitBrief, type DelegatedSession, type DelegatedStatus, type StreamItem } from "./stream-items";

const NO_SESSIONS: ReadonlySet<string> = new Set();
const STATUS_LABELS: Record<DelegatedStatus, string> = { running: "Running", waiting: "Waiting for you", finished: "Finished", failed: "Failed", unclear: "Check it" };

/** The label and body of a message Draft wrote for the session, without the bracketed lead-in the agent reads. */
type NoticeSource = Extract<NonNullable<Extract<StreamItem, { type: "user" }>["source"]>, { type: "watch_result" | "watch_waiting" }>;

function describeSource(source: NoticeSource, text: string): { who: string; body: string } {
  const withoutOpen = text.replace(/\nOpen: https?:\/\/\S+$/, "");
  switch (source.type) {
    case "watch_waiting":
      return { who: "a session it started is waiting for a person", body: withoutOpen.replace(/^\[Session "[^\n]*?" is waiting for a person — ([\s\S]*?)\] /, "$1. ") };
    default:
      return { who: "result from a session it started", body: withoutOpen.replace(/^\[Result from session "[^\n]*?"(?: \(id [^)]*\))? — ([\s\S]*?)\]\s*/, "") || withoutOpen };
  }
}

/** One line about a brief: who the session is, its lead and its team. */
function briefSummary(brief: string): string {
  const you = /You are "([^"]+)", started by (.+?) \(session/.exec(brief);
  const team = /team "([^"]+)"/.exec(brief);
  const mates = brief.split("\n").filter((line) => /^- "[^"]+" \(session /.test(line)).length;
  const parts = you ? [`you are ${you[1]}`, `lead: ${you[2]}`] : [];
  if (team) parts.push(`team ${team[1]}`, `${mates} teammate${mates === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/** A session this thread started: its name, how it is going, and a way to open it. */
function DelegatedRow({ session, status, onOpenSession }: { session: DelegatedSession; status: DelegatedStatus; onOpenSession?: (sessionId: string) => void }) {
  return (
    <div className="ui-delegated">
      <span className="ui-delegated__title">{session.title ?? "A new session"}</span>
      <span className={`ui-delegated__status ui-delegated__status--${status}`} role="status">{STATUS_LABELS[status]}</span>
      {onOpenSession ? <button type="button" className="ui-link" onClick={() => onOpenSession(session.sessionId)}>Open</button> : session.url && <a className="ui-link" href={session.url} target="_blank" rel="noreferrer">Open</a>}
    </div>
  );
}

const keyOf = (item: StreamItem) => (item.type === "pending" ? `pending-${item.key}` : item.type === "live" ? `live-${item.messageId}` : item.type === "tool" && item.agent ? item.agent.key : item.seq);

function formatInput(input: unknown): string {
  return typeof input === "string" ? input : JSON.stringify(input, null, 2);
}

/** A text-style action under a waiting message. */
function ActionLink({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return <button type="button" className="ui-link ui-stream__steer" onClick={onClick}>{children}</button>;
}

const SLOW_SEND_MS = 10_000;
const SLOW_TICK_MS = 1_000;

/** Looks like a sent message. A line under it shows only when the message is blocked or has waited long. */
function PendingBubble({ item, mine, harness, onSteer, onCancel, onShowRequest, onSkipQuestions, onDismissPrompt }: { item: Extract<StreamItem, { type: "pending" }>; mine: boolean; harness: string; onSteer?: (inputId: string) => void | Promise<void>; onCancel?: (inputId: string) => void | Promise<void>; onShowRequest?: () => void; onSkipQuestions?: () => void; onDismissPrompt?: () => void }) {
  const { input } = item;
  const [action, setAction] = useState<"steer" | "cancel" | "requested" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  async function act(kind: "steer" | "cancel", callback: (id: string) => void | Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setAction(kind);
    setError(null);
    try {
      await callback(input.id);
      setAction(kind === "steer" ? "requested" : "cancel");
    } catch {
      setAction(null);
      setError(kind === "cancel" ? "Could not cancel. The message may already have been sent." : "Could not send now. Try again.");
    } finally {
      inFlight.current = false;
    }
  }
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), SLOW_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const showNote = isBlocked(input, item.hostWait) || now - Date.parse(input.created_at) >= SLOW_SEND_MS;
  return (
    <>
      {!mine && <span className="ui-stream__who">{item.author}</span>}
      {input.text && <p className="ui-stream__bubble">{splitBrief(input.text).task}</p>}
      <AttachmentChips attachments={input.attachments} />
      {showNote && <span className="ui-muted ui-stream__pending-note" role="status">{inputStatusLine(input, item.ownerName, now, item.hostWait, harness)}</span>}
      {onSteer && input.mine && input.state === "queued" && input.reason === "composer_busy" && !action && (
        <ActionLink onClick={() => void act("steer", onSteer)}>Send now</ActionLink>
      )}
      {action && <span className="ui-muted ui-stream__pending-note" role="status">{action === "steer" ? "Sending…" : action === "cancel" ? "Cancelling…" : "Send requested"}</span>}
      {error && <span className="ui-error" role="alert">{error}</span>}
      {onSkipQuestions && input.state === "queued" && input.reason === "question_prompt" && (
        <ActionLink onClick={onSkipQuestions}>Send now</ActionLink>
      )}
      {onDismissPrompt && input.state === "queued" && isPromptBlock(input.reason) && (
        <ActionLink onClick={onDismissPrompt}>Dismiss in terminal <kbd className="ui-kbd">Esc</kbd></ActionLink>
      )}
      {onShowRequest && input.state === "queued" && input.reason === "permission_prompt" && (
        <ActionLink onClick={onShowRequest}>Review it</ActionLink>
      )}
      {onCancel && input.mine && input.state === "queued" && (action === null || action === "requested") && (
        <ActionLink onClick={() => void act("cancel", onCancel)}>Cancel</ActionLink>
      )}
    </>
  );
}

function Item({ item, allItems = [], waitingSessions = NO_SESSIONS, onOpenSession, mine, ownerName, hostName, viewerId, linkFor, harness, onSteer, onCancel, onShowRequest, onSkipQuestions, onDismissPrompt, settled, idPrefix }: { item: StreamItem; allItems?: StreamItem[]; waitingSessions?: ReadonlySet<string>; onOpenSession?: (sessionId: string) => void; mine: boolean; ownerName: string; hostName: string | null; viewerId?: string; linkFor?: (seq: number) => string; harness: string; onSteer?: (inputId: string) => void | Promise<void>; onCancel?: (inputId: string) => void | Promise<void>; onShowRequest?: () => void; onSkipQuestions?: () => void; onDismissPrompt?: () => void; settled?: boolean; idPrefix?: string }) {
  switch (item.type) {
    case "user":
      if (item.agentId) {
        return (
          <>
            <span className="ui-stream__who">Prompt</span>
            <p className="ui-stream__text">{item.text}</p>
          </>
        );
      }
      if (item.source?.type === "delegated_task" || item.source?.type === "peer_message") {
        const fromId = item.source.fromSessionId;
        const body = item.source.type === "peer_message" ? item.text.replace(/^\[From "[^\n]*?" \(session [^)]*\)\] /, "") : item.text;
        // A lead or teammate is an agent: it reads like a teammate's message, marked so nobody takes it for a person.
        return (
          <>
            <span className="ui-stream__who">{item.source.fromName} <span className="ui-stream__chip ui-stream__chip--agent">Agent</span>{onOpenSession && item.source.fromName !== "Draft" && <> · <button type="button" className="ui-link" onClick={() => onOpenSession(fromId)}>Open</button></>}</span>
            {body && <p className="ui-stream__bubble">{body}</p>}
            {item.brief && (
              <Disclosure seq={item.seq} summary={<><span className="ui-stream__tool">Team brief</span><span className="ui-stream__summary ui-muted">{briefSummary(item.brief)}</span></>}>
                {() => <p className="ui-stream__text ui-muted">{item.brief}</p>}
              </Disclosure>
            )}
            <MessageActions text={body} at={item.at} linkUrl={linkFor?.(item.seq)} />
          </>
        );
      }
      if (item.source?.type === "team_update") {
        const joinedId = item.source.sessionId;
        return <p className="ui-stream__note">{item.source.name} joined the team{onOpenSession && <> · <button type="button" className="ui-link" onClick={() => onOpenSession(joinedId)}>Open</button></>}</p>;
      }
      if (item.source) {
        const open = /^Open: (https?:\/\/\S+)$/m.exec(item.text)?.[1];
        const openId = item.source.childSessionId;
        const { who, body } = describeSource(item.source, item.text);
        return (
          <>
            <span className="ui-stream__who"><span className="ui-stream__chip">Draft</span> {who}{(onOpenSession || open) && <> · {onOpenSession ? <button type="button" className="ui-link" onClick={() => onOpenSession(openId)}>Open</button> : <a className="ui-link" href={open} target="_blank" rel="noreferrer">Open</a>}</>}</span>
            <Prose html={cachedMarkdown(body)} />
            <MessageActions text={item.text} at={item.at} linkUrl={linkFor?.(item.seq)} />
          </>
        );
      }
      return (
        <>
          {!mine && <span className="ui-stream__who">{item.authorName ?? item.author ?? ownerName}</span>}
          {item.text && <p className="ui-stream__bubble">{item.text}</p>}
          <AttachmentChips attachments={item.attachments} />
          <MessageActions text={item.text} at={item.at} linkUrl={linkFor?.(item.seq)} />
        </>
      );
    case "pending":
      return <PendingBubble item={item} mine={mine} harness={harness} onSteer={onSteer} onCancel={onCancel} onShowRequest={onShowRequest} onSkipQuestions={onSkipQuestions} onDismissPrompt={onDismissPrompt} />;
    case "assistant":
      return (
        <>
          <Prose html={cachedMarkdown(item.text)} />
          <MessageActions text={item.text} at={item.at} linkUrl={linkFor?.(item.seq)} />
        </>
      );
    case "live":
      return <LiveText text={item.text} />;
    case "thinking":
      return (
        <Disclosure seq={item.seq} summary="Thinking">
          {() => <p className="ui-stream__text ui-muted">{item.text}</p>}
        </Disclosure>
      );
    case "note":
      if (item.interruptedBy) {
        const mine = item.interruptedBy.id === viewerId;
        return <p className="ui-stream__note ui-stream__note--interrupted">{mine ? "You interrupted" : `Interrupted by ${item.interruptedBy.name}`}</p>;
      }
      return <p className="ui-stream__note">{item.text}</p>;
    case "agent_message": {
      const preview = oneLine(item.text);
      return (
        <Disclosure seq={item.seq} summary={<>
          <span className="ui-stream__tool">Agent</span>
          <span className="ui-stream__summary">
            @{item.from} {item.kind === "idle" ? "finished" : item.kind === "handback" ? "reported back" : (item.summary ?? "sent a message")}
            {preview && <span className="ui-muted"> · {preview}</span>}
          </span>
        </>}>
          {() => item.text
            ? <Prose className="ui-prose ui-stream__agent-body" html={cachedMarkdown(item.text)} />
            : <p className="ui-stream__text ui-muted">No details.</p>}
        </Disclosure>
      );
    }
    case "approval":
      if (item.kind === "question" && item.questions.length > 0) {
        const answers = item.resolved?.answers ?? {};
        return (
          <div className="ui-stream__note ui-stream__answers">
            <p>Question · {approvalOutcome(item, hostName)}</p>
            <ul>
              {item.questions.map((q) => (
                <li key={q.key}>
                  <span className="ui-muted">{q.question}</span>
                  {answers[q.key] !== undefined && <strong> {q.isSecret ? "••••" : [answers[q.key]].flat().join(", ")}</strong>}
                </li>
              ))}
            </ul>
          </div>
        );
      }
      return (
        <p className="ui-stream__note">
          {item.tool}
          {item.summary && <> {item.summary}</>}
          {" · "}
          {approvalOutcome(item, hostName)}
        </p>
      );
    case "tool":
      if (item.agent) return <AgentPanel agent={item.agent} seq={item.seq} />;
      if (item.delegated) return <DelegatedRow session={item.delegated} status={delegatedStatus(allItems, item.delegated.sessionId, waitingSessions)} onOpenSession={onOpenSession} />;
      if (item.name === "ExitPlanMode" && typeof (item.input as { plan?: unknown } | null)?.plan === "string") {
        return (
          <Disclosure seq={item.seq} initiallyOpen summary={<span className="ui-stream__tool">Plan</span>}>
            {() => <Prose className="ui-plan__body ui-prose" html={cachedMarkdown((item.input as { plan: string }).plan)} />}
          </Disclosure>
        );
      }
      if (item.children) {
        const title = typeof (item.input as { description?: unknown } | null)?.description === "string" ? (item.input as { description: string }).description : "";
        const agentName = typeof (item.input as { name?: unknown } | null)?.name === "string" ? (item.input as { name: string }).name : "";
        const steps = item.children.filter((child) => child.type === "tool").length;
        return (
          <Disclosure seq={item.seq} summary={<>
            <span className="ui-stream__tool">{item.name}</span>
            {agentName && <span className="ui-stream__summary">@{agentName} </span>}
            {title && <span className="ui-stream__summary ui-stream__summary--title">{title}</span>}
            {!settled && item.result === null && <span className="ui-muted"> · running</span>}
            {item.result?.isError && <span className="ui-error"> · failed</span>}
            {steps > 0 && <span className="ui-muted"> · {steps} {steps === 1 ? "step" : "steps"}</span>}
          </>}>
            {() => <>
              <ol className="ui-stream__nested">
                {item.children!.map((child) => (
                  <li key={keyOf(child)} id={child.type === "pending" || child.type === "live" ? undefined : `${idPrefix ?? ""}${messageDomId(child.seq)}`} className={`ui-stream__item ui-stream__item--${child.type}`}>
                    <Item item={child} settled={settled} idPrefix={idPrefix} mine ownerName={ownerName} hostName={hostName} viewerId={viewerId} linkFor={linkFor} harness={harness} />
                  </li>
                ))}
              </ol>
              {item.result?.isError && <pre className="ui-stream__code ui-stream__code--error">{item.result.text || "(no output)"}</pre>}
            </>}
          </Disclosure>
        );
      }
      return (
        <Disclosure seq={item.seq} summary={<>
          <span className="ui-stream__tool">{item.name}</span>
          {item.summary && <span className="ui-stream__summary">{item.summary}</span>}
          {!settled && item.result === null && <span className="ui-muted"> · running</span>}
          {item.result?.isError && <span className="ui-error"> · failed</span>}
        </>}>
          {() => <>
            <pre className="ui-stream__code">{formatInput(item.input)}</pre>
            {item.result && (
              <pre className={`ui-stream__code${item.result.isError ? " ui-stream__code--error" : ""}`}>
                {item.result.text || "(no output)"}
                {item.result.truncated ? "\n… output clipped" : ""}
              </pre>
            )}
          </>}
        </Disclosure>
      );
  }
}


/** Open requests are shown in the approval panel, not in the stream. */
function MountProbe({ id }: { id: string }) {
  useEffect(() => countRowMount(id), [id]);
  return null;
}

function MissingMessages({ onVisible, onJump }: { onVisible: () => void; onJump: () => void }) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) onVisible(); });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [onVisible]);
  return <li ref={ref} className="ui-session__notice"><button type="button" className="ui-link" onClick={onJump}>Jump to latest</button></li>;
}

const StreamList = memo(function StreamList({
  items: all,
  ownerName = "User",
  hostName = null,
  viewerId,
  viewerName = "",
  viewerIsOwner = false,
  harness = "claude",
  onSteer,
  onCancel,
  onShowRequest,
  onSkipQuestions,
  onDismissPrompt,
  linkFor,
  highlightSeq = null,
  showEmpty = true,
  settled = false,
  idPrefix,
  waitingSessions,
  onOpenSession,
  traceSessionId,
  jump,
}: {
  items: StreamItem[];
  ownerName?: string;
  hostName?: string | null;
  /** Tells "You interrupted" from "Interrupted by …". */
  viewerId?: string;
  /** With `viewerIsOwner`, tells the viewer's messages from a teammate's. */
  viewerName?: string;
  viewerIsOwner?: boolean;
  /** The agent that runs the session, for the wording of a waiting message. */
  harness?: string;
  /** Puts a waiting message into the running turn. Without it, the Send now action is hidden. */
  onSteer?: (inputId: string) => void | Promise<void>;
  onCancel?: (inputId: string) => void | Promise<void>;
  onShowRequest?: () => void;
  onSkipQuestions?: () => void;
  onDismissPrompt?: () => void;
  /** Builds the link to one message. Without it, the link action is hidden. */
  linkFor?: (seq: number) => string;
  highlightSeq?: number | null;
  showEmpty?: boolean;
  settled?: boolean;
  idPrefix?: string;
  /** Sessions this thread started that wait on a person, so their row says so. */
  waitingSessions?: ReadonlySet<string>;
  /** Opens a session inside the app. Without it, a link to a session opens its web address. */
  onOpenSession?: (sessionId: string) => void;
  /** Only for the latency trace: which session this list shows. */
  traceSessionId?: string;
  jump?: { from: number; onVisible: () => void; onJump: () => void } | null;
}) {
  const lastSeq = [...all].reverse().find((item) => item.type !== "pending" && item.type !== "live")?.seq;
  useLayoutEffect(() => {
    if (!traceSessionId || lastSeq === undefined) return;
    startFlickerProbe();
    trace("rendered", { sessionId: traceSessionId, seq: lastSeq });
  }, [traceSessionId, lastSeq]);
  const items = all.filter((item) => item.type !== "approval" || item.resolved !== null);
  const jumpIndex = jump ? items.findIndex((item) => item.type !== "pending" && item.type !== "live" && item.seq > jump.from) : -1;
  if (items.length === 0) return showEmpty ? <p className="ui-muted" role="status">Waiting for the first message…</p> : null;

  return (
    <ol className="ui-stream">
      {items.map((item, index) => {
        // A message Draft wrote for the session (a result, a teammate, a notice) reads as the agent's, not as something a person typed.
        // A lead's task or a teammate's message sits where a teammate's would. Other notes Draft wrote read as the agent's.
        const fromAgent = item.type === "user" && (item.source?.type === "delegated_task" || item.source?.type === "peer_message");
        const fromDraft = item.type === "user" && item.source !== null && !fromAgent;
        const human = (item.type === "user" || item.type === "pending") && !fromDraft;
        const mine = fromAgent ? false : human ? isMine(item, { id: viewerId, name: viewerName, isOwner: viewerIsOwner }) : true;
        return (
          <Fragment key={keyOf(item)}>
          {jump && index === jumpIndex && <MissingMessages onVisible={jump.onVisible} onJump={jump.onJump} />}
          <li
            id={item.type === "pending" || item.type === "live" ? undefined : `${idPrefix ?? ""}${item.type === "tool" && item.agent?.hostSeq === null ? `agent-${encodeURIComponent(item.agent.key)}` : messageDomId(item.seq)}`}
            className={`ui-stream__item ui-stream__item--${item.type === "pending" ? "user" : item.type === "live" || fromDraft ? "assistant" : item.type}${item.type === "tool" && (item.children || item.agent) ? " ui-stream__item--agent" : ""}${human ? ` ui-stream__item--human${mine ? "" : " ui-stream__item--theirs"}` : ""}${item.type !== "pending" && item.type !== "live" && item.seq === highlightSeq ? " ui-stream__item--highlight" : ""}`}
          >
            {traceSessionId && <MountProbe id={String(keyOf(item))} />}
            <Item item={item} settled={settled} idPrefix={idPrefix} allItems={all} waitingSessions={waitingSessions} onOpenSession={onOpenSession} mine={mine} ownerName={ownerName} hostName={hostName} viewerId={viewerId} linkFor={linkFor} harness={harness} onSteer={onSteer} onCancel={onCancel} onShowRequest={onShowRequest} onSkipQuestions={onSkipQuestions} onDismissPrompt={onDismissPrompt} />
          </li>
          </Fragment>
        );
      })}
    </ol>
  );
});

export function SessionStream({ liveItems, separateLive = false, ...props }: Parameters<typeof StreamList>[0] & { liveItems?: StreamItem[]; separateLive?: boolean }) {
  if (!liveItems) return <StreamList {...props} />;
  const { onSteer, onCancel, onShowRequest, onSkipQuestions, onDismissPrompt, ...history } = props;
  const hasHistory = history.items.some((item) => item.type !== "approval" || item.resolved !== null);
  return <div className="ui-stream-group">
    <StreamList {...history} showEmpty={props.showEmpty !== false && (hasHistory || liveItems.length === 0)} />
    {separateLive && liveItems.length > 0 && <p className="ui-muted">Latest activity</p>}
    {liveItems.length > 0 && <StreamList {...props} jump={null} items={liveItems} />}
  </div>;
}
