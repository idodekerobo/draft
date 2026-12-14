import { Skeleton, SkeletonRegion } from "../loading/Skeleton";

/** The sidebar's session list while it first loads. */
export function SessionListSkeleton() {
  return (
    <SkeletonRegion label="Loading sessions">
      <ul className="ui-sessions__list" aria-hidden="true">
        {["70%", "52%", "63%", "45%", "66%", "58%"].map((width) => (
          <li key={width} className="ui-sessions__row ui-sessions__row--skeleton">
            <span className="ui-sessions__row-top"><Skeleton width={width} /><Skeleton width={24} height={10} /></span>
            <span className="ui-sessions__row-sub"><Skeleton width="44%" height={11} /></span>
          </li>
        ))}
      </ul>
    </SkeletonRegion>
  );
}

/** A session's messages while the first page loads. */
export function TranscriptSkeleton() {
  return (
    <SkeletonRegion label="Loading this session" className="ui-session__column ui-skeleton-stack">
      {[["38%"], ["92%", "84%", "61%"], ["46%"], ["88%", "73%"]].map((block, index) => (
        <span key={index} className="ui-skeleton-stack__block">
          {block.map((width) => <Skeleton key={width} width={width} />)}
        </span>
      ))}
    </SkeletonRegion>
  );
}
