import { afterEach, describe, expect, it } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { CloudStartNoticeView } from "./CloudStartNotice";
import type { LiveSession } from "./types";

afterEach(cleanup);

const longAgo = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
const cloud = (fields: Partial<LiveSession>) => ({ id: "s1", status: "starting", execution_target: "sandbox", last_seq: 9, started_at: longAgo, waking: true, ...fields }) as LiveSession;
const clock = (container: HTMLElement) => container.querySelector(".ui-session__start-clock")!.textContent!.trim();

describe("CloudStartNoticeView clock", () => {
  it("counts a wake from the wake attempt, not from when the session was created", () => {
    const { container } = render(<CloudStartNoticeView session={cloud({ attempt_started_at: new Date(Date.now() - 5000).toISOString() })} />);
    expect(clock(container)).toMatch(/^0:0[4-7]$/);
  });

  it("falls back to the session start when the server sent no attempt time", () => {
    const { container } = render(<CloudStartNoticeView session={cloud({ waking: false, started_at: new Date(Date.now() - 9000).toISOString() })} />);
    expect(clock(container)).toMatch(/^0:(0[89]|1[01])$/);
  });
});
