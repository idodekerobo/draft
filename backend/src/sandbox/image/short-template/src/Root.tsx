import { Composition } from "remotion";
import { Short } from "./Short";
import { FPS, totalSeconds, type ShortProps } from "./types";

const sample: ShortProps = {
  title: "Sample short",
  kicker: "Sample data",
  scenes: [
    { kind: "statement", heading: "One clear point per scene", body: "A line of detail, if it helps." },
    { kind: "list", heading: "What changed", items: ["First change", "Second change", "Third change"] },
    { kind: "stat", value: "3", label: "things shipped" },
  ],
};

export const Root = () => (
  <Composition
    id="Short"
    component={Short}
    width={720}
    height={1280}
    fps={FPS}
    durationInFrames={Math.round(totalSeconds(sample) * FPS)}
    defaultProps={sample}
    calculateMetadata={({ props }) => ({ durationInFrames: Math.round(totalSeconds(props) * FPS) })}
  />
);
