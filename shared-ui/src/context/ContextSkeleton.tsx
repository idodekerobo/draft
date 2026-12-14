import { Skeleton, SkeletonRegion } from "../loading/Skeleton";

/** The context reader while its documents load: the list on the left, one document on the right. */
export function ContextSkeleton() {
  return (
    <SkeletonRegion label="Loading context" className="ui-context">
      <div className="ui-context__list ui-skeleton-stack__block" aria-hidden="true">
        {["70%", "54%", "82%", "61%", "48%", "74%"].map((width) => <Skeleton key={width} width={width} />)}
      </div>
      <div className="ui-context__doc ui-skeleton-stack" aria-hidden="true">
        <Skeleton width="40%" height={30} />
        {[["94%", "88%", "63%"], ["91%", "79%", "85%", "42%"]].map((block, index) => (
          <span key={index} className="ui-skeleton-stack__block">
            {block.map((width) => <Skeleton key={width} width={width} />)}
          </span>
        ))}
      </div>
    </SkeletonRegion>
  );
}
