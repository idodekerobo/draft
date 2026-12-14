import { Skeleton, SkeletonRegion, SkeletonRows } from "./Skeleton";

/** A page before anything about it is known: a title and a few rows. */
export function PageSkeleton() {
  return (
    <SkeletonRegion label="Loading page" className="ui-page ui-skeleton-stack">
      <Skeleton width={180} height={30} />
      <SkeletonRows rows={4} />
    </SkeletonRegion>
  );
}
