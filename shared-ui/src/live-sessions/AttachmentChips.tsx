"use client";

import { attachmentKind, type AttachmentInfo } from "draft-core/live-sessions";
import { useAttachmentLinksAvailable, useAttachmentUrl } from "./attachment-links";

const KILOBYTE = 1024;
const sizeText = (bytes: number) => (bytes < KILOBYTE * KILOBYTE ? `${Math.max(1, Math.round(bytes / KILOBYTE))} KB` : `${(bytes / (KILOBYTE * KILOBYTE)).toFixed(1)} MB`);

const FileIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M4 1.5h5L12.5 5v9a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5v-12a.5.5 0 0 1 .5-.5Z" />
    <path d="M9 1.5V5h3.5" />
  </svg>
);

/**
 * One file of a message. An image is a small picture that opens full size; any other file is a chip with its name and size
 * that downloads it. A chip stands in for a picture whose link could not be made. One query serves both, so the two never
 * ask for the link against each other.
 */
function Chip({ attachment, canLink }: { attachment: AttachmentInfo; canLink: boolean }) {
  const link = useAttachmentUrl(attachment.id);
  const image = attachmentKind(attachment.mime) === "image";

  if (canLink && image && !link.isError) {
    return (
      <li className="ui-files__item">
        {link.data ? (
          <a className="ui-files__image" href={link.data} target="_blank" rel="noopener noreferrer" aria-label={`Open ${attachment.name}`}>
            <img src={link.data} alt={attachment.name} loading="lazy" onError={() => void link.refetch()} />
          </a>
        ) : (
          <span className="ui-files__image ui-files__image--waiting" role="img" aria-label={`Loading ${attachment.name}`} />
        )}
      </li>
    );
  }

  const label = (
    <>
      <FileIcon />
      <span className="ui-files__name" title={attachment.name}>{attachment.name}</span>
      <span className="ui-muted ui-files__size">{sizeText(attachment.size_bytes)}</span>
    </>
  );
  return (
    <li className="ui-files__item">
      {link.data ? (
        <a className="ui-files__file" href={link.data} target="_blank" rel="noopener noreferrer" aria-label={`${image ? "Open" : "Download"} ${attachment.name}`}>{label}</a>
      ) : (
        <span className="ui-files__file ui-files__file--waiting">{label}</span>
      )}
      {link.isError && (
        <button type="button" className="ui-link ui-files__retry" aria-label={`Try again to load ${attachment.name}`} onClick={() => void link.refetch()}>Try again</button>
      )}
    </li>
  );
}

/** The files of a message, under its text. Without links from the app, every file shows as a name. */
export function AttachmentChips({ attachments }: { attachments: AttachmentInfo[] | undefined }) {
  const canLink = useAttachmentLinksAvailable();
  if (!attachments || attachments.length === 0) return null;
  return (
    <ul className="ui-files" aria-label="Attached files">
      {attachments.map((attachment) => <Chip key={attachment.id} attachment={attachment} canLink={canLink} />)}
    </ul>
  );
}
