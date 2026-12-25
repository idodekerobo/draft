import type { ReactNode } from "react";
import { AbsoluteFill, Easing, Series, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { TITLE_SECONDS, sceneSeconds, type Scene, type ShortProps } from "./types";

const INK = "#292521";
const MUTED = "#6E675F";
const PAPER = "#FAF8F5";
const ACCENT = "#A94312";
const GRADIENT = "linear-gradient(90deg, #FFDE59, #FF914D)";
const EASE = Easing.bezier(0.23, 1, 0.32, 1);

/** Longer text gets smaller type, so a scene never overflows the frame. */
const fit = (text: string, sizes: [number, number, number]) => (text.length < 40 ? sizes[0] : text.length < 90 ? sizes[1] : sizes[2]);

function Rise({ delay = 0, children }: { delay?: number; children: ReactNode }) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const from = delay * fps;
  const shown = interpolate(frame, [from, from + 0.5 * fps], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: EASE });
  return <div style={{ opacity: shown, translate: `0px ${(1 - shown) * 28}px` }}>{children}</div>;
}

function Progress() {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  return (
    <div style={{ position: "absolute", top: 56, left: 64, right: 64, height: 6, borderRadius: 3, background: "#E4DED6", overflow: "hidden" }}>
      <div style={{ width: `${(frame / (durationInFrames - 1)) * 100}%`, height: "100%", background: GRADIENT }} />
    </div>
  );
}

const heading = (text: string) => (
  <div style={{ fontSize: fit(text, [76, 62, 50]), fontWeight: 700, lineHeight: 1.12, letterSpacing: "-0.02em", overflowWrap: "anywhere" }}>{text}</div>
);

const detail = (text: string) => <div style={{ fontSize: fit(text, [40, 38, 34]), lineHeight: 1.4, color: MUTED, overflowWrap: "anywhere" }}>{text}</div>;

function SceneView({ scene }: { scene: Scene }) {
  if (scene.kind === "stat") {
    return (
      <>
        <Rise><div style={{ fontSize: scene.value.length > 6 ? 130 : 210, fontWeight: 800, lineHeight: 1, letterSpacing: "-0.04em", color: ACCENT }}>{scene.value}</div></Rise>
        <Rise delay={0.2}>{heading(scene.label)}</Rise>
        {scene.body ? <Rise delay={0.4}>{detail(scene.body)}</Rise> : null}
      </>
    );
  }
  if (scene.kind === "list") {
    return (
      <>
        <Rise>{heading(scene.heading)}</Rise>
        <div style={{ display: "flex", flexDirection: "column", gap: 32, marginTop: 12 }}>
          {scene.items.map((item, index) => (
            <Rise key={index} delay={0.4 + index * 0.5}>
              <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
                <div style={{ flex: "none", width: 16, height: 16, borderRadius: 8, marginTop: 18, background: GRADIENT }} />
                <div style={{ fontSize: fit(item, [42, 38, 34]), lineHeight: 1.3, overflowWrap: "anywhere" }}>{item}</div>
              </div>
            </Rise>
          ))}
        </div>
      </>
    );
  }
  return (
    <>
      <Rise>{heading(scene.heading)}</Rise>
      {scene.body ? <Rise delay={0.35}>{detail(scene.body)}</Rise> : null}
    </>
  );
}

const Frame = ({ children }: { children: ReactNode }) => (
  <AbsoluteFill style={{ padding: "120px 64px", justifyContent: "center", gap: 36 }}>{children}</AbsoluteFill>
);

export function Short({ title, kicker, scenes }: ShortProps) {
  const { fps } = useVideoConfig();
  return (
    <AbsoluteFill style={{ background: PAPER, color: INK, fontFamily: "Inter, system-ui, sans-serif" }}>
      <Series>
        <Series.Sequence durationInFrames={Math.round(TITLE_SECONDS * fps)}>
          <Frame>
            {/* No entrance here: the first frame is also the cover image. */}
            <div style={{ width: 96, height: 12, borderRadius: 6, background: GRADIENT }} />
            {kicker ? <div style={{ fontSize: 34, fontWeight: 600, color: ACCENT }}>{kicker}</div> : null}
            <div style={{ fontSize: fit(title, [96, 78, 62]), fontWeight: 800, lineHeight: 1.06, letterSpacing: "-0.03em", overflowWrap: "anywhere" }}>{title}</div>
          </Frame>
        </Series.Sequence>
        {scenes.map((scene, index) => (
          <Series.Sequence key={index} durationInFrames={Math.round(sceneSeconds(scene) * fps)}>
            <Frame><SceneView scene={scene} /></Frame>
          </Series.Sequence>
        ))}
      </Series>
      <Progress />
      <div style={{ position: "absolute", bottom: 56, left: 64, fontSize: 28, fontWeight: 600, color: MUTED }}>Draft</div>
    </AbsoluteFill>
  );
}
