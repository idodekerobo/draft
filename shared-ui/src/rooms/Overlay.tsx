"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

const GAP = 6;
const CLOSE_DRAG_PX = 80;

const matches = (query: string) => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
export const isPhone = () => matches("(pointer: coarse)");

/** A panel over the page: beside what opened it on a computer, a bottom sheet on a phone. */
export function Overlay({ label, anchor, sheet, onClose, children }: { label: string; anchor: DOMRect | null; sheet: boolean; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<CSSProperties>({ visibility: "hidden" });
  const [drag, setDrag] = useState(0);
  const from = useRef<number | null>(null);
  // Read while rendering: a field inside takes focus before any effect runs.
  const [before] = useState(() => document.activeElement as HTMLElement | null);

  useLayoutEffect(() => {
    const el = panel.current;
    if (!el || sheet || !anchor) return setPlace({});
    const { offsetWidth: width, offsetHeight: height } = el;
    const below = anchor.bottom + GAP;
    const top = below + height <= window.innerHeight - GAP ? below : Math.max(GAP, anchor.top - GAP - height);
    setPlace({ top, left: Math.max(GAP, Math.min(anchor.right - width, window.innerWidth - width - GAP)) });
  }, [anchor, sheet]);

  useEffect(() => {
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
    return () => before?.focus?.({ preventScroll: true });
  }, [before]);

  const end = () => {
    from.current = null;
    if (drag > CLOSE_DRAG_PX) onClose();
    else setDrag(0);
  };
  return createPortal(
    <div className={`ui-overlay${sheet ? " ui-overlay--sheet" : ""}`} onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
      <div ref={panel} className="ui-overlay__panel" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} style={sheet ? { translate: `0 ${drag}px` } : place}>
        {sheet && <div className="ui-overlay__grip" aria-hidden="true"
          onPointerDown={(event: PointerEvent<HTMLDivElement>) => { from.current = event.clientY; event.currentTarget.setPointerCapture?.(event.pointerId); }}
          onPointerMove={(event) => { if (from.current !== null) setDrag(Math.max(0, event.clientY - from.current)); }}
          onPointerUp={end} onPointerCancel={end} />}
        {children}
      </div>
    </div>,
    document.body,
  );
}
