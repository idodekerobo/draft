"use client";

import { useEffect, useRef } from "react";
import type { AttachmentItem } from "./useAttachments";

const KILOBYTE = 1024;

function sizeText(bytes: number): string {
  if (bytes < KILOBYTE * KILOBYTE) return `${Math.max(1, Math.round(bytes / KILOBYTE))} KB`;
  return `${(bytes / (KILOBYTE * KILOBYTE)).toFixed(1)} MB`;
}

const FileIcon = () => (
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M4 1.5h5L12.5 5v9a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5Z" />
    <path d="M9 1.5V5h3.5" />
  </svg>
);
const WarningIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M8 2 14.5 13.5h-13L8 2Z" />
    <path d="M8 6.5v3M8 11.5v.01" />
  </svg>
);
const CloseIcon = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
    <path d="m3.5 3.5 9 9m0-9-9 9" />
  </svg>
);

/**
 * The files of the message being written. Removing one moves focus to the next file's remove button, or to the
 * message box when none is left, so the keyboard never loses its place.
 */
export function AttachmentTiles({ items, onRemove, onRetry, onEmpty }: { items: AttachmentItem[]; onRemove(key: string): void; onRetry(key: string): void; onEmpty?: () => void }) {
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const focusAfterRemove = useRef<number | null>(null);

  useEffect(() => {
    const index = focusAfterRemove.current;
    if (index === null) return;
    focusAfterRemove.current = null;
    const next = items[Math.min(index, items.length - 1)];
    if (next) removeButtons.current.get(next.key)?.focus();
    else onEmpty?.();
  }, [items, onEmpty]);

  if (items.length === 0) return null;
  return (
    <ul className="ui-attach" aria-label="Attached files" aria-live="polite">
      {items.map((item, index) => (
        <li key={item.key} className="ui-attach__tile" data-status={item.status}>
          {item.previewUrl ? <img className="ui-attach__thumb" src={item.previewUrl} alt="" /> : <span className="ui-attach__icon"><FileIcon /></span>}
          <span className="ui-attach__body">
            <span className="ui-attach__name" title={item.name}>{item.name}</span>
            {item.status === "error" ? (
              <span className="ui-attach__status ui-error"><WarningIcon />{item.message}</span>
            ) : (
              <span className="ui-attach__status ui-muted">{item.status === "uploading" ? "Uploading…" : sizeText(item.file.size)}</span>
            )}
          </span>
          {item.status === "error" && item.retryable && (
            <button type="button" className="ui-attach__action ui-link" aria-label={`Retry upload of ${item.name}`} onClick={() => onRetry(item.key)}>Retry</button>
          )}
          <button
            type="button"
            className="ui-attach__remove"
            aria-label={`Remove ${item.name}`}
            ref={(node) => {
              if (node) removeButtons.current.set(item.key, node);
              else removeButtons.current.delete(item.key);
            }}
            onClick={() => {
              focusAfterRemove.current = index;
              onRemove(item.key);
            }}
          >
            <CloseIcon />
          </button>
        </li>
      ))}
    </ul>
  );
}
