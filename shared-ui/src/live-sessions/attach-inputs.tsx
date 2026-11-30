"use client";

import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") { setOpen(false); triggerRef.current?.focus(); }
    }
    function outside(event: PointerEvent) {
      if (!menuRef.current?.contains(event.target as Node) && !triggerRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("keydown", dismiss);
    document.addEventListener("pointerdown", outside);
    return () => { document.removeEventListener("keydown", dismiss); document.removeEventListener("pointerdown", outside); };
  }, [open]);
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
        <span className="ui-attach-menu-anchor">
          <button ref={triggerRef} type="button" className="ui-btn ui-attach-trigger" aria-label="Attach files" aria-haspopup="menu" aria-expanded={open} disabled={attachments.full} title={attachments.full ? `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.` : "Attach files"} onClick={() => setOpen((value) => !value)}><span aria-hidden="true" /></button>
          {open && <div ref={menuRef} className="ui-attach-menu" role="menu"><button type="button" role="menuitem" onClick={() => { setOpen(false); fileRef.current?.click(); }}>Attach file</button></div>}
        </span>
      </>
    ) : null,
  };
}
