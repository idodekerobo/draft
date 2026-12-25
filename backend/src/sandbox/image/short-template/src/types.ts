export type Scene =
  | { kind: "statement"; heading: string; body?: string; seconds?: number }
  | { kind: "list"; heading: string; items: string[]; seconds?: number }
  | { kind: "stat"; value: string; label: string; body?: string; seconds?: number };

export type ShortProps = {
  title: string;
  /** Small line above the title, such as a date or a project name. */
  kicker?: string;
  scenes: Scene[];
};

export const FPS = 30;
export const TITLE_SECONDS = 3;

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

const sceneText = (scene: Scene) =>
  scene.kind === "list"
    ? [scene.heading, ...scene.items].join(" ")
    : scene.kind === "stat"
      ? [scene.value, scene.label, scene.body ?? ""].join(" ")
      : [scene.heading, scene.body ?? ""].join(" ");

/** Long enough to read the words at a relaxed pace, unless the scene sets its own time. */
export const sceneSeconds = (scene: Scene) => scene.seconds ?? Math.min(9, Math.max(3.5, 1.5 + words(sceneText(scene)) / 3));

export const totalSeconds = (props: ShortProps) => props.scenes.reduce((sum, scene) => sum + sceneSeconds(scene), TITLE_SECONDS);
