"use client";

import { useRef, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "draft-core/live-sessions";
import type { AttachmentsState } from "./useAttachments";

/**
 * The three ways a message box takes files: a paste in the text, a drop on the form, and a button that opens the file picker.
 * With no files state, a box takes none: the paste is left to the browser and the button is not drawn.
 */
export function useAttachInputs(attachments: AttachmentsState | undefined): {
  formProps: { onDragOver(event: DragEvent): void; onDrop(event: DragEvent): void };
  onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void;
  picker: ReactNode;
} {
  const fileRef = useRef<HTMLInputElement>(null);
  return {
    formProps: {
      onDragOver(event) {
        if (attachments && event.dataTransfer.types.includes("Files")) event.preventDefault();
      },
      onDrop(event) {
        if (!attachments || !event.dataTransfer.files.length) return;
        event.preventDefault();
        attachments.add(Array.from(event.dataTransfer.files));
      },
    },
    onPaste(event) {
      const files = Array.from(event.clipboardData.files);
      if (!attachments || files.length === 0) return;
      // Text pasted along with a file stays in the clipboard event, so only the files are taken here.
      event.preventDefault();
      attachments.add(files);
    },
    picker: attachments ? (
      <>
        <input ref={fileRef} type="file" multiple className="ui-visually-hidden" tabIndex={-1} onChange={(event) => { attachments.add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
        <button type="button" className="ui-btn" disabled={attachments.full} title={attachments.full ? `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.` : "Attach files"} onClick={() => fileRef.current?.click()}>Attach files</button>
      </>
    ) : null,
  };
}
