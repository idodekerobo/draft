import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import type { ReactNode } from "react";

export type RoomKind = "channel" | "dm";
const SECTIONS: ReadonlyArray<{ kind: RoomKind; label: string; add: string }> = [
  { kind: "channel", label: "Channels", add: "New channel" },
  { kind: "dm", label: "Chats", add: "New chat" },
];

export function RoomNav({ collapsed, onToggle, onCreate, renderRooms }: {
  collapsed?: RoomKind[];
  onToggle?: (kind: RoomKind) => void;
  onCreate?: (kind: RoomKind) => void;
  renderRooms?: (kind: RoomKind, open: boolean) => ReactNode;
} = {}) {
  return (
    <div className="ui-rooms-nav">
      {SECTIONS.map(({ kind, label, add }) => {
        const open = collapsed !== undefined && !collapsed.includes(kind);
        const Chevron = open ? ChevronDown : ChevronRight;
        return (
          <section key={kind} aria-label={label}>
            <div className="ui-rooms-nav__header">
              <button type="button" className="ui-rooms-nav__toggle" aria-expanded={open} disabled={!onToggle} onClick={onToggle && (() => onToggle(kind))}>
                <Chevron size={14} aria-hidden="true" />{label}
              </button>
              <button type="button" className="ui-rooms-nav__add" aria-label={add} title={add} disabled={!onCreate} onClick={onCreate && (() => onCreate(kind))}>
                <Plus size={14} aria-hidden="true" />
              </button>
            </div>
            {renderRooms?.(kind, open)}
          </section>
        );
      })}
    </div>
  );
}
