"use client";

import { QUICK_REACTIONS } from "draft-core/rooms";
import { Copy, Pencil, Plus, Reply } from "lucide-react";
import { toast } from "../toast";
import { Overlay } from "./Overlay";

/** What press and hold on a message opens on a phone. */
export function MessageMenu({ body, onReact, onMore, onReply, onEdit, onClose }: { body: string; onReact: (emoji: string) => void; onMore: () => void; onReply?: () => void; onEdit?: () => void; onClose: () => void }) {
  return (
    <Overlay label="Actions for this message" anchor={null} sheet onClose={onClose}>
      <div className="ui-message-menu__quick">
        {QUICK_REACTIONS.map((emoji) => <button key={emoji} type="button" aria-label={`React with ${emoji}`} onClick={() => onReact(emoji)}>{emoji}</button>)}
        <button type="button" aria-label="More emoji" onClick={onMore}><Plus size={20} aria-hidden="true" /></button>
      </div>
      <div className="ui-message-menu__items">
        {onReply && <button type="button" onClick={onReply}><Reply size={18} aria-hidden="true" />Reply in thread</button>}
        {onEdit && <button type="button" onClick={onEdit}><Pencil size={18} aria-hidden="true" />Edit message</button>}
        {body && <button type="button" onClick={() => { onClose(); void navigator.clipboard.writeText(body).catch(() => toast.error("Could not copy the message.")); }}><Copy size={18} aria-hidden="true" />Copy text</button>}
      </div>
    </Overlay>
  );
}
