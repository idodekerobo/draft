import { FlowShell } from "../onboarding/flow";
import { SkeletonLines } from "./Skeleton";

/** Onboarding, welcome and connect screens while they load: the frame and a short column. */
export function FlowSkeleton({ label }: { label: string }) {
  return (
    <FlowShell>
      <SkeletonLines label={label} lines={4} />
    </FlowShell>
  );
}
