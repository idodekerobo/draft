"use client";

import { ColumnToggleButton } from "./SessionsLayout";
import { withPendingSessions, type PendingStart } from "./pending-starts";
import { sessionTitle } from "./sessions-list";

/** A session that was just started and does not exist on the server yet. It uses the session view's layout, so the real view replaces it in place. */
export function PendingSessionView({ start, onRetry, onEdit }: { start: PendingStart; onRetry: () => void; onEdit: () => void }) {
  const [row] = withPendingSessions([], [start]);
  return (
    <div className="ui-session">
      <header className="ui-session__header">
        <nav className="ui-session__crumbs" aria-label="Breadcrumb">
          <ColumnToggleButton where="main" />
          <div className="ui-session__heading">
            <h1 className="ui-session__title">{sessionTitle(row!)}</h1>
            <span className="ui-muted ui-session__meta">
              You{row!.folder_name && <> · <span className="ui-session__folder">{row!.folder_name}</span></>} · {start.error ? "Did not start" : "Starting…"}
            </span>
          </div>
        </nav>
      </header>
      {start.error && (
        <div className="ui-session__notice" role="alert">
          <p className="ui-error">{start.error}</p>
          <p>
            <button type="button" className="ui-link" onClick={onRetry}>Try again</button>{" "}
            <button type="button" className="ui-link" onClick={onEdit}>Edit message</button>
          </p>
        </div>
      )}
      <div className="ui-session__scroll">
        <div className="ui-session__column">
          <ol className="ui-stream">
            <li className="ui-stream__item ui-stream__item--user ui-stream__item--human">
              <p className="ui-stream__bubble">{start.request.text}</p>
            </li>
          </ol>
        </div>
      </div>
      <div className="ui-session__footer">
        <div className="ui-session__column">
          {!start.error && <p className="ui-muted ui-session__notice" role="status">You can send another message once the session has started.</p>}
        </div>
      </div>
    </div>
  );
}
