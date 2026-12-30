"use client";

import type { RoomNotifyLevel } from "draft-core/push";
import { Bell, BellOff, Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";

const CHOICES: ReadonlyArray<{ level: RoomNotifyLevel | null; label: string; help: string }> = [
  { level: null, label: "Default", help: "Follows your notification settings" },
  { level: "all", label: "All messages", help: "Every new message and reply" },
  { level: "mentions", label: "Mentions only", help: "Only when someone mentions you" },
  { level: "mute", label: "Mute", help: "Nothing from here" },
];

/** This person's notification choice for one room, at the right of its header. */
export function NotifyLevelMenu({ level, onChange }: { level: RoomNotifyLevel | null; onChange: (level: RoomNotifyLevel | null) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const current = CHOICES.find((choice) => choice.level === level) ?? CHOICES[0]!;
  const close = () => { setOpen(false); trigger.current?.focus(); };

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function move(step: number) {
    const items = Array.from(root.current!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
    items[(items.indexOf(document.activeElement as HTMLButtonElement) + step + items.length) % items.length]?.focus();
  }

  return (
    <div ref={root} className="ui-notify" onKeyDown={(event) => {
      if (!open) return;
      if (event.key === "Escape") close();
      else if (event.key === "ArrowDown") move(1);
      else if (event.key === "ArrowUp") move(-1);
      else return;
      event.preventDefault();
    }}>
      <button ref={trigger} type="button" className="ui-btn ui-notify__trigger" aria-haspopup="menu" aria-expanded={open}
        aria-label={`Notifications: ${current.label}`} onClick={() => setOpen((was) => !was)}>
        {level === "mute" ? <BellOff size={14} aria-hidden="true" /> : <Bell size={14} aria-hidden="true" />}
        <span>{level === null ? "Notifications" : current.label}</span>
      </button>
      {open && (
        <div className="ui-notify__menu" role="menu" aria-label="Notifications for this room">
          {CHOICES.map((choice) => (
            <button key={choice.label} type="button" role="menuitemradio" aria-checked={choice.level === level}
              onClick={() => { close(); if (choice.level !== level) onChange(choice.level); }}>
              <span>{choice.label}<small>{choice.help}</small></span>
              {choice.level === level && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
