import { MAX_INPUT_CHARS } from "draft-core/live-sessions";
import { afterEach, describe, expect, it, mock } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SessionComposer } from "./SessionComposer";
import type { LiveSessionInput } from "./types";
import { useAttachments, type AttachmentItem, type AttachmentsState } from "./useAttachments";
import type { AttachmentInfo } from "draft-core/live-sessions";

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

  it("says why Resend failed on an ended session", async () => {
    const act = mock(async () => { throw new Error("session_ended"); });
    renderComposer({ ended: true, act, inputs: [input({ state: "failed", reason: "session_ended" })] });
    fireEvent.click(screen.getByRole("button", { name: "Resend" }));
    expect((await screen.findByRole("alert")).textContent).toBe("This session has ended, so this message can't be sent.");
  });

  it("shows a general message when Dismiss fails for an unknown reason", async () => {
    const act = mock(async () => { throw new Error("input_update_failed"); });
    renderComposer({ act, inputs: [input({ state: "failed" })] });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not dismiss. Try again.");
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


describe("SessionComposer files", () => {
  const info = (n: number): AttachmentInfo => ({ id: `a${n}`, name: `${n}.png`, mime: "image/png", size_bytes: 10 });
  const item = (n: number, patch: Partial<AttachmentItem> = {}): AttachmentItem => ({
    key: `k${n}`, file: new File(["x"], `${n}.png`, { type: "image/png" }), name: `${n}.png`, kind: "image", previewUrl: null, status: "ready", message: null, retryable: true, attachment: info(n), ...patch,
  });
  function state(items: AttachmentItem[] = []) {
    const finish = mock((_sent: boolean) => {});
    return {
      items,
      ready: items.flatMap((i) => (i.status === "ready" && i.attachment ? [i.attachment] : [])),
      held: [],
      busy: items.some((i) => i.status === "uploading"),
      sending: false,
      failed: items.some((i) => i.status === "error"),
      full: items.length >= 5,
      add: mock(() => {}), remove: mock(() => {}), retry: mock(() => {}), clear: mock(() => {}),
      beginSend: mock<AttachmentsState["beginSend"]>(() => finish),
      finish,
    } satisfies AttachmentsState & { finish: typeof finish };
  }
  const withFiles = (attachments: AttachmentsState, props: Partial<Parameters<typeof SessionComposer>[0]> = {}) => {
    const send = mock(async (_text: string, _files?: AttachmentInfo[]) => {});
    render(<SessionComposer sessionId="s1" inputs={[]} send={send} act={mock(async () => {})} ownerName="Maya" ended={false} attachments={attachments} {...props} />);
    return send;
  };

  it("takes pasted files for the message and leaves the paste of plain text alone", () => {
    const attachments = state();
    withFiles(attachments);
    const box = screen.getByRole("textbox");
    const file = new File(["x"], "shot.png", { type: "image/png" });
    expect(fireEvent.paste(box, { clipboardData: { files: [file] } })).toBe(false);
    expect(attachments.add).toHaveBeenCalledWith([file]);
    attachments.add.mockClear();
    expect(fireEvent.paste(box, { clipboardData: { files: [], getData: () => "words" } })).toBe(true);
    expect(attachments.add).not.toHaveBeenCalled();
  });

  it("adds files from the picker and a drop", () => {
    const attachments = state();
    withFiles(attachments);
    const file = new File(["hello"], "notes.txt");
    const button = screen.getByRole("button", { name: "Attach files" });
    const form = button.closest("form")!;
    const picker = form.querySelector('input[type="file"]')!;
    fireEvent.change(picker, { target: { files: [file] } });
    expect(attachments.add).toHaveBeenCalledWith([file]);
    fireEvent.drop(form, { dataTransfer: { files: [file] } });
    expect(attachments.add).toHaveBeenCalledTimes(2);
  });

  it("takes a file dropped on the text box itself", () => {
    const attachments = state();
    withFiles(attachments);
    const file = new File(["hello"], "notes.txt");
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: { types: ["Files"] } });
    expect(screen.getByRole("textbox").dispatchEvent(over)).toBe(false);
    fireEvent.drop(screen.getByRole("textbox"), { dataTransfer: { files: [file] } });
    expect(attachments.add).toHaveBeenCalledWith([file]);
  });

  it("does not take pasted files when the session cannot", () => {
    const send = mock(async () => {});
    render(<SessionComposer sessionId="s1" inputs={[]} send={send} act={mock(async () => {})} ownerName="Maya" ended={false} />);
    expect(fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [new File(["x"], "a.png")] } })).toBe(true);
  });

  it("sends files with blank text, in order, and clears them once the send works", async () => {
    const attachments = state([item(1), item(2)]);
    const send = withFiles(attachments);
    const button = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(send).toHaveBeenCalledWith("", [info(1), info(2)]));
    await waitFor(() => expect(attachments.finish).toHaveBeenCalledWith(true));
  });

  it("sends the text with the files", async () => {
    const attachments = state([item(1)]);
    const send = withFiles(attachments);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "look at this" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(send).toHaveBeenCalledWith("look at this", [info(1)]));
  });

  it("clears the files and text immediately, then restores them if sending fails", async () => {
    let reject!: (error: Error) => void;
    const send = mock(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    const api = { uploadAttachment: async () => info(1) };
    function Composer() {
      const attachments = useAttachments(api, "send-failure");
      return <SessionComposer sessionId="send-failure" inputs={[]} send={send} act={async () => {}} ownerName="Maya" ended={false} attachments={attachments} />;
    }
    render(<Composer />);
    fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [item(1).file] } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "try me" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.queryByRole("button", { name: "Remove 1.png" })).toBeNull();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    await act(async () => reject(new Error("queue_full")));
    await screen.findByText("Too many messages are waiting. Try again soon.");
    expect(screen.getByRole("button", { name: "Remove 1.png" })).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("try me");
  });

  it("cannot send the same files twice while the first send is still going", async () => {
    const attachments = state([item(1)]);
    attachments.beginSend.mockImplementationOnce(() => attachments.finish);
    attachments.beginSend.mockImplementation(() => null);
    let finish: () => void = () => {};
    const send = withFiles(attachments);
    send.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const button = screen.getByRole("button", { name: "Send" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(send).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(attachments.finish).toHaveBeenCalledWith(true));
  });

  it("holds the send while a file uploads, and when a file could not be attached, and says why", () => {
    withFiles(state([item(1, { status: "uploading", attachment: null })]));
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    withFiles(state([item(1), item(2, { status: "error", attachment: null, retryable: false, message: "2.png is 41.0 MB. The limit is 30 MB." })]), { sessionId: "s2" });
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("2.png is 41.0 MB. The limit is 30 MB.")).toBeTruthy();
    expect(screen.getByText("Remove the file that could not be attached to send.")).toBeTruthy();
  });

  it("shows each file with a remove button named for it, and a retry only where it can help", () => {
    const attachments = state([item(1), item(2, { status: "error", attachment: null, retryable: true, message: "Could not upload 2.png." }), item(3, { status: "error", attachment: null, retryable: false, message: "No." })]);
    withFiles(attachments);
    expect(screen.getByRole("button", { name: "Remove 1.png" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove 3.png" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Retry upload of/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry upload of 2.png" }));
    expect(attachments.retry).toHaveBeenCalledWith("k2");
    fireEvent.click(screen.getByRole("button", { name: "Remove 1.png" }));
    expect(attachments.remove).toHaveBeenCalledWith("k1");
  });

  it("moves focus to the message box when the last file is removed", () => {
    const attachments = state([item(1)]);
    const { rerender } = render(<SessionComposer sessionId="s1" inputs={[]} send={mock(async () => {})} act={mock(async () => {})} ownerName="Maya" ended={false} attachments={attachments} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove 1.png" }));
    rerender(<SessionComposer sessionId="s1" inputs={[]} send={mock(async () => {})} act={mock(async () => {})} ownerName="Maya" ended={false} attachments={state([])} />);
    expect(document.activeElement).toBe(screen.getByRole("textbox"));
  });

  it("moves focus to the next file's remove button when one of several is removed", () => {
    const first = state([item(1), item(2)]);
    const { rerender } = render(<SessionComposer sessionId="s1" inputs={[]} send={mock(async () => {})} act={mock(async () => {})} ownerName="Maya" ended={false} attachments={first} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove 1.png" }));
    rerender(<SessionComposer sessionId="s1" inputs={[]} send={mock(async () => {})} act={mock(async () => {})} ownerName="Maya" ended={false} attachments={state([item(2)])} />);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove 2.png" }));
  });

  it("tells a waiting message's readers how many files it carries", () => {
    renderComposer({ inputs: [input({ attachments: [info(1), info(2)] }), input({ id: "i2", attachments: [info(3)] })] });
    expect(screen.getByText("2 files attached")).toBeTruthy();
    expect(screen.getByText("1 file attached")).toBeTruthy();
  });
});
