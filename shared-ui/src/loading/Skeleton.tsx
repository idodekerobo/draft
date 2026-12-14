import type { ReactNode } from "react";

/** One shimmer bar. Screen skeletons are built from this and the two below. */
export function Skeleton({ width = "100%", height = 14 }: { width?: string | number; height?: number }) {
  return <span aria-hidden="true" className="ui-skeleton" style={{ width, height }} />;
}

/** Wraps a screen's skeleton and names what is loading. CSS shows it after a short delay, so a fast load does not flash. */
export function SkeletonRegion({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className={`ui-skeleton-region${className ? ` ${className}` : ""}`} role="status" aria-label={label} aria-busy="true">
      {children}
    </div>
  );
}

const WIDTHS = ["72%", "54%", "63%", "47%", "68%", "58%"];

/** A list in the shape of `ui-rows`: one or two lines a row, with a button-sized block when rows have an action. */
export function SkeletonRows({ rows = 3, lines = 1, action = false }: { rows?: number; lines?: 1 | 2; action?: boolean }) {
  return (
    <ul className="ui-rows" aria-hidden="true">
      {Array.from({ length: rows }, (_, row) => (
        <li key={row} className="ui-skeleton-row">
          <span className="ui-skeleton-row__text">
            <Skeleton width={WIDTHS[row % WIDTHS.length]} />
            {lines === 2 && <Skeleton width="32%" height={11} />}
          </span>
          {action && <Skeleton width={64} height={28} />}
        </li>
      ))}
    </ul>
  );
}

/** A few stacked bars, for a wait inside a panel or a page that has no list shape. */
export function SkeletonLines({ label, lines = 3, className }: { label: string; lines?: number; className?: string }) {
  return (
    <SkeletonRegion label={label} className={`ui-skeleton-lines${className ? ` ${className}` : ""}`}>
      {Array.from({ length: lines }, (_, line) => <Skeleton key={line} width={WIDTHS[line % WIDTHS.length]} />)}
    </SkeletonRegion>
  );
}
