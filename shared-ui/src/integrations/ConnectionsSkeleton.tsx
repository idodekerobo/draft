import { Skeleton, SkeletonRegion } from "../loading/Skeleton";

/** The tool list while connection status loads. */
export function ConnectionsSkeleton() {
  return (
    <SkeletonRegion label="Loading connections">
      <ul className="ui-rows" aria-hidden="true">
        {["46%", "58%", "40%", "52%", "44%"].map((width) => (
          <li key={width} className="ui-tool-row">
            <div className="ui-tool-row__main">
              <span className="ui-dot ui-dot--none" />
              <Skeleton width={28} height={28} />
              <Skeleton width={width} />
              <Skeleton width="50%" height={11} />
              <Skeleton width={72} height={28} />
            </div>
          </li>
        ))}
      </ul>
    </SkeletonRegion>
  );
}
