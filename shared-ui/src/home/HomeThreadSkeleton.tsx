import { Skeleton, SkeletonRegion } from "../loading/Skeleton";

/** Draft's thread on Home, both while its session is found and while its messages load. */
export function HomeThreadSkeleton() {
  return (
    <>
      <header className="ui-session__header ui-session__header--home">
        <h2 className="ui-session__title">Draft</h2>
      </header>
      <SkeletonRegion label="Loading your conversation with Draft" className="ui-home-thread__skeleton">
        <Skeleton width="58%" />
        <Skeleton width="82%" />
        <Skeleton width="44%" />
      </SkeletonRegion>
      <div className="ui-skeleton-composer" aria-hidden="true" />
    </>
  );
}
