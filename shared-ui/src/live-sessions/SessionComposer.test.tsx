import { MAX_INPUT_CHARS } from "draft-core/live-sessions";
import { afterEach, describe, expect, it, mock } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SessionComposer } from "./SessionComposer";
import type { LiveSessionInput } from "./types";

afterEach(cleanup);

const input = (patch: Partial<LiveSessionInput>): LiveSessionInput => ({
  id: "i1", author_user_id: "u1", author_name: "Priya", text: "run the tests", state: "queued", reason: null,
  created_at: new Date().toISOString(), updated_at: new Date().toISOString(), mine: true, ...patch,
});

function renderComposer(props: Partial<Parameters<typeof SessionComposer>[0]> = {}) {
  const send = mock(async (_text: string) => {});
  const act = mock(async (_id: string, _action: "resend" | "dismiss") => {});
  render(<SessionComposer sessionId="s1" inputs={[]} send={send} act={act} ownerName="Maya" ended={false} {...props} />);
  return { send, act };
}

describe("SessionComposer", () => {
  it("accepts a long plan within the shared limit and keeps an oversized paste visible", async () => {
    const { send } = renderComposer();
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    const plan = "a".repeat(100_000) + "END_OF_PLAN";
    fireEvent.change(box, { target: { value: plan } });
    expect(box.value).toBe(plan);
    expect(box.hasAttribute("maxlength")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith(plan));
    const tooLong = "a".repeat(MAX_INPUT_CHARS + 1);
    fireEvent.change(box, { target: { value: tooLong } });
    expect(box.value).toBe(tooLong);
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("1 characters over");
  });
  it("sends the message on Enter and clears the box", async () => {
    const { send } = renderComposer();
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "  please add tests  " } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith("please add tests"));
    await waitFor(() => expect(box.value).toBe(""));
  });

  it("clears the box before the send finishes", async () => {
    const { send } = renderComposer();
    let finish = () => {};
    send.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "hello" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("");
    finish();
  });

  it("Shift+Enter does not send", () => {
    const { send } = renderComposer();
    const box = screen.getByRole("textbox");
    fireEvent.change(box, { target: { value: "line" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the text and shows the reason when sending fails", async () => {
    const { send } = renderComposer();
    send.mockImplementation(async () => {
      throw new Error("queue_full");
    });
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Too many messages are waiting. Try again soon.");
    expect(box.value).toBe("hello");
  });

  it("shows the state line of a waiting message", () => {
    renderComposer({ inputs: [input({ reason: "composer_busy" })] });
    expect(screen.getByText("Queued, Maya is typing in the terminal")).toBeTruthy();
  });

  it("offers Resend for the sender's uncertain message only", async () => {
    const { act } = renderComposer({ inputs: [input({ state: "uncertain" }), input({ id: "i2", mine: false, state: "uncertain", author_name: "Dev" })] });
    expect(screen.getAllByText("May not have been delivered.").length).toBe(2);
    expect(screen.getAllByRole("button", { name: "Resend" }).length).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Resend" }));
    expect(act).toHaveBeenCalledWith("i1", "resend");
  });

  it("replaces the box when the session has ended", () => {
    renderComposer({ ended: true });
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("keeps an unsent draft when the composer remounts, per session", () => {
    const props = { inputs: [], send: mock(async () => {}), act: mock(async () => {}), ownerName: "Maya" };
    const first = render(<SessionComposer sessionId="draft-a" ended={false} {...props} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "half a thought" } });
    first.unmount();
    const other = render(<SessionComposer sessionId="draft-b" ended={false} {...props} />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    other.unmount();
    render(<SessionComposer sessionId="draft-a" ended={false} {...props} />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("half a thought");
  });

  it("drops the draft once the session has ended", () => {
    const props = { inputs: [], send: mock(async () => {}), act: mock(async () => {}), ownerName: "Maya" };
    const first = render(<SessionComposer sessionId="draft-end" ended={false} {...props} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "too late" } });
    first.rerender(<SessionComposer sessionId="draft-end" ended {...props} />);
    first.unmount();
    render(<SessionComposer sessionId="draft-end" ended={false} {...props} />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });
});

 it("keeps Resume disabled through a pending request and displays failures", async () => {
  let finish!: () => void;
  const onResume = mock(() => new Promise<void>((resolve) => { finish = resolve; }));
  renderComposer({ ended: true, onResume });
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  const button = screen.getByRole("button", { name: "Resuming…" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  fireEvent.click(button);
  expect(onResume).toHaveBeenCalledTimes(1);
  finish();
  await waitFor(() => expect((screen.getByRole("button", { name: "Resume" }) as HTMLButtonElement).disabled).toBe(false));
  onResume.mockImplementation(async () => { throw new Error("startup failed"); });
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toBe("startup failed");
});
