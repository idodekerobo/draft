import { useRef, type MouseEvent, type PointerEvent } from "react";

const HOLD_MS = 450;
const MOVE_PX = 10;

/** Handlers for a press and hold with a finger. The click that ends it does nothing else. */
export function useLongPress(onHold: () => void, ignore?: string) {
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const held = useRef(false);
  const cancel = () => { if (press.current) clearTimeout(press.current.timer); press.current = null; };
  return {
    onPointerDown(event: PointerEvent) {
      held.current = false;
      cancel();
      // Events from an open panel reach here too, through React, though it is elsewhere on the page.
      if (event.pointerType !== "touch" || !event.currentTarget.contains(event.target as Node) || (ignore && (event.target as Element).closest(ignore))) return;
      // A pill inside a message handles its own press.
      event.stopPropagation();
      press.current = { x: event.clientX, y: event.clientY, timer: setTimeout(() => { press.current = null; held.current = true; onHold(); }, HOLD_MS) };
    },
    onPointerMove(event: PointerEvent) {
      if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > MOVE_PX) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture(event: MouseEvent) {
      if (!held.current) return;
      held.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
    onContextMenu(event: MouseEvent) { if (held.current || press.current) event.preventDefault(); },
  };
}
