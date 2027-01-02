"use client";

import type { RoomReaction } from "draft-core/rooms";
import { SmilePlus } from "lucide-react";
import { reactionCount, reactorNames } from "./reactions";
import { useLongPress } from "./useLongPress";

function Pill({ reaction, viewerId, nameOf, onReact, onShowNames }: { reaction: RoomReaction; viewerId: string; nameOf: (userId: string) => string; onReact: (emoji: string, on: boolean) => void; onShowNames: () => void }) {
  const mine = reaction.userIds.includes(viewerId);
  const count = reactionCount(reaction);
  const names = reactorNames(reaction, viewerId, nameOf);
  const press = useLongPress(onShowNames);
  return (
    <button type="button" className="ui-reaction" aria-pressed={mine} data-tip={names}
      aria-label={`${reaction.emoji}, ${count} ${count === 1 ? "reaction" : "reactions"}: ${names}`} onClick={() => onReact(reaction.emoji, !mine)} {...press}>
      <span className="ui-reaction__emoji" aria-hidden="true">{reaction.emoji}</span>
      <span aria-hidden="true">{count}</span>
    </button>
  );
}

export function MessageReactions({ reactions, viewerId, nameOf, onReact, onShowNames, onAdd }: {
  reactions: readonly RoomReaction[];
  viewerId: string;
  nameOf: (userId: string) => string;
  onReact: (emoji: string, on: boolean) => void;
  /** Press and hold, where there is no hover to show who reacted. */
  onShowNames: () => void;
  onAdd: (anchor: DOMRect) => void;
}) {
  if (reactions.length === 0) return null;
  return (
    <div className="ui-reactions">
      {reactions.map((reaction) => <Pill key={reaction.emoji} reaction={reaction} viewerId={viewerId} nameOf={nameOf} onReact={onReact} onShowNames={onShowNames} />)}
      <button type="button" className="ui-reaction ui-reaction--add" aria-label="Add reaction" data-tip="Add reaction" onClick={(event) => onAdd(event.currentTarget.getBoundingClientRect())}>
        <SmilePlus size={15} aria-hidden="true" />
      </button>
    </div>
  );
}
