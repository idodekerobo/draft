import { afterEach, describe, expect, it, mock } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "../test-render";
import { clearDraft, NEW_SESSION_DRAFT_KEY } from "./drafts";
import { clearAttachmentDraftsForTests } from "./useAttachments";
import { SessionStartScreen, clearSessionStartValues, type StartRequest, type StartResult } from "./SessionStartScreen";

const toastMessage = mock((_text: string, _options?: unknown) => {});
mock.module("../toast", () => ({ toast: { message: toastMessage } }));

afterEach(() => { cleanup(); clearSessionStartValues(); clearDraft(NEW_SESSION_DRAFT_KEY); clearAttachmentDraftsForTests(); toastMessage.mockClear(); });

type Start = (request: StartRequest, progress?: (step: string) => void, files?: File[]) => Promise<StartResult>;

function setup(options: { canAttach?: boolean; onStart?: Start } = {}) {
  const onStart = mock(options.onStart ?? (async () => ({ ok: true }) as StartResult));
  render(<SessionStartScreen recentFolders={["/work/marigold"]} onBrowse={async () => null} onStart={onStart as Start} canAttach={options.canAttach} />);
  return { onStart, box: screen.getByRole("textbox") as HTMLTextAreaElement };
}
const png = (name = "shot.png") => new File([new Uint8Array(10)], name, { type: "image/png" });

describe("SessionStartScreen files", () => {
  it("takes no files unless the app can send them, and then starts as before", async () => {
    const { onStart, box } = setup();
    expect(screen.queryByRole("button", { name: "Attach files" })).toBeNull();
    expect(fireEvent.paste(box, { clipboardData: { files: [png()] } })).toBe(true);
    fireEvent.change(box, { target: { value: "go" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    expect(onStart.mock.calls[0]).toHaveLength(1);
  });

  it("holds a pasted file as a tile with its size, and does not upload it", () => {
    const { box } = setup({ canAttach: true });
    expect(fireEvent.paste(box, { clipboardData: { files: [png("shot.png")] } })).toBe(false);
    expect(screen.getByText("shot.png")).toBeTruthy();
    expect(screen.getByText("1 KB")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove shot.png" })).toBeTruthy();
  });

  it("hands the held files to the app with the start, then clears the tiles", async () => {
    const file = png("shot.png");
    const { onStart, box } = setup({ canAttach: true });
    fireEvent.paste(box, { clipboardData: { files: [file] } });
    fireEvent.change(box, { target: { value: "what is this" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1));
    const [request, progress, files] = onStart.mock.calls[0]!;
    expect(request).toMatchObject({ text: "what is this", folderPath: "/work/marigold" });
    expect(progress).toBeUndefined();
    expect(files).toEqual([file]);
    await waitFor(() => expect(screen.queryByText("shot.png")).toBeNull());
  });

  it("keeps the files when the start fails, so a retry still has them", async () => {
    const { onStart, box } = setup({ canAttach: true, onStart: async () => ({ ok: false, error: "start_failed" }) });
    fireEvent.paste(box, { clipboardData: { files: [png("shot.png")] } });
    fireEvent.change(box, { target: { value: "go" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(onStart).toHaveBeenCalled());
    await waitFor(() => expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText("shot.png")).toBeTruthy();
  });

  it("will not start while a file could not be attached, says why, and starts once it is removed", async () => {
    const { onStart, box } = setup({ canAttach: true });
    fireEvent.change(box, { target: { value: "go" } });
    fireEvent.paste(box, { clipboardData: { files: [new File(["x"], "run.exe")] } });
    expect(screen.getByText("Remove the file that could not be attached to start.")).toBeTruthy();
    const start = screen.getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onStart).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove run.exe" }));
    expect(start.disabled).toBe(false);
    expect(document.activeElement).toBe(box);
  });

  it("adds files from the picker and from a drop", () => {
    setup({ canAttach: true });
    const form = screen.getByRole("button", { name: "Start" }).closest("form")!;
    const picker = form.querySelector('input[type="file"]')!;
    fireEvent.change(picker, { target: { files: [png("a.png")] } });
    fireEvent.drop(form, { dataTransfer: { files: [png("b.png")] } });
    expect(screen.getByText("a.png")).toBeTruthy();
    expect(screen.getByText("b.png")).toBeTruthy();
  });

  it("takes a file dropped on the text box itself", () => {
    const { box } = setup({ canAttach: true });
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: { types: ["Files"] } });
    expect(box.dispatchEvent(over)).toBe(false);
    fireEvent.drop(box, { dataTransfer: { files: [png("dropped.png")] } });
    expect(screen.getByText("dropped.png")).toBeTruthy();
  });

  it("keeps the files when the person leaves the screen and comes back", () => {
    setup({ canAttach: true });
    fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [png("shot.png")] } });
    cleanup();
    setup({ canAttach: true });
    expect(screen.getByText("shot.png")).toBeTruthy();
  });

  it("keeps the first five of too many files and says so once", () => {
    const { box } = setup({ canAttach: true });
    fireEvent.paste(box, { clipboardData: { files: [1, 2, 3, 4, 5, 6, 7].map((n) => png(`${n}.png`)) } });
    expect(screen.getAllByRole("button", { name: /^Remove / })).toHaveLength(5);
    expect(toastMessage).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: "Attach files" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("still needs a first message: files alone do not start a session", () => {
    const { onStart, box } = setup({ canAttach: true });
    fireEvent.paste(box, { clipboardData: { files: [png()] } });
    expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onStart).not.toHaveBeenCalled();
  });

  it("takes files for a Codex session too", async () => {
    const { onStart, box } = setup({ canAttach: true });
    fireEvent.click(screen.getByRole("button", { name: "Agent and model" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Codex" }));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.paste(box, { clipboardData: { files: [png("shot.png")] } });
    fireEvent.change(box, { target: { value: "go" } });
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(onStart).toHaveBeenCalled());
    expect(onStart.mock.calls[0]![0]).toMatchObject({ harness: "codex" });
    expect(onStart.mock.calls[0]![2]).toHaveLength(1);
  });
});
