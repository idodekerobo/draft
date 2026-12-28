import { MAX_ATTACHMENT_BYTES, MAX_SESSION_ATTACHMENTS } from "draft-core/live-sessions";
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { AttachmentInfo } from "draft-core/live-sessions";

const toastMessage = mock((_text: string, _options?: unknown) => {});
mock.module("../toast", () => ({ toast: { message: toastMessage } }));

const { ATTACHMENT_LIMIT_NOTICE, useAttachments, clearAttachmentDraftsForTests, discardHeldAttachments } = await import("./useAttachments");
import type { LiveSessionsApi } from "./types";

afterEach(cleanup);
beforeEach(() => { toastMessage.mockClear(); clearAttachmentDraftsForTests(); });

const png = (name = "shot.png", size = 10) => {
  const file = new File([new Uint8Array(1)], name, { type: "image/png" });
  Object.defineProperty(file, "size", { value: size });
  return file;
};

type Upload = { file: File; resolve: (a: AttachmentInfo) => void; reject: (e: Error) => void };

function setup() {
  const uploads: Upload[] = [];
  const api = {
    uploadAttachment: (_sessionId: string, file: File) => new Promise<AttachmentInfo>((resolve, reject) => uploads.push({ file, resolve, reject })),
  } as unknown as LiveSessionsApi;
  const hook = renderHook(() => useAttachments(api, "s1"));
  const info = (name: string): AttachmentInfo => ({ id: `id-${name}`, name, mime: "image/png", size_bytes: 10 });
  return { ...hook, uploads, info };
}

describe("useAttachments", () => {
  it("keeps ready attachments when a session view unmounts and mounts again", async () => {
    const first = setup();
    act(() => first.result.current.add([png("kept.png")]));
    await waitFor(() => expect(first.uploads).toHaveLength(1));
    await act(async () => first.uploads[0]!.resolve(first.info("kept.png")));
    first.unmount();

    const second = setup();
    await waitFor(() => expect(second.result.current.ready.map((file) => file.name)).toEqual(["kept.png"]));
    expect(second.uploads).toHaveLength(0);
  });

  it("does not start a duplicate upload when the view remounts during upload", async () => {
    const first = setup();
    act(() => first.result.current.add([png("pending.png")]));
    await waitFor(() => expect(first.uploads).toHaveLength(1));
    first.unmount();

    const second = setup();
    expect(second.result.current.items[0]?.status).toBe("uploading");
    expect(second.uploads).toHaveLength(0);
    await act(async () => first.uploads[0]!.resolve(first.info("pending.png")));
    await waitFor(() => expect(second.result.current.ready.map((file) => file.name)).toEqual(["pending.png"]));
  });

  it("keeps sending files hidden across remounts and preserves files added during the send", async () => {
    const first = setup();
    act(() => first.result.current.add([png("sending.png")]));
    await act(async () => first.uploads[0]!.resolve(first.info("sending.png")));
    let finish: ((sent: boolean) => void) | null = null;
    act(() => { finish = first.result.current.beginSend(first.result.current.ready); });
    expect(first.result.current.items).toEqual([]);
    first.unmount();

    const second = setup();
    expect(second.result.current.sending).toBe(true);
    expect(second.result.current.items).toEqual([]);
    act(() => second.result.current.add([png("next.png")]));
    await act(async () => second.uploads[0]!.resolve(second.info("next.png")));
    act(() => finish!(true));
    expect(second.result.current.sending).toBe(false);
    expect(second.result.current.ready).toEqual([second.info("next.png")]);
  });

  it("uploads an added image and marks it ready with the details the server gave", async () => {
    const { result, uploads, info } = setup();
    act(() => result.current.add([png("a.png")]));
    expect(result.current.items[0]).toMatchObject({ name: "a.png", kind: "image", status: "uploading" });
    expect(result.current.busy).toBe(true);
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => uploads[0]!.resolve(info("a.png")));
    expect(result.current.items[0]!.status).toBe("ready");
    expect(result.current.ready).toEqual([info("a.png")]);
    expect(result.current.busy).toBe(false);
  });

  it("uploads one file at a time, in the order they were added", async () => {
    const { result, uploads, info } = setup();
    act(() => result.current.add([png("a.png"), png("b.png"), png("c.png")]));
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(uploads[0]!.file.name).toBe("a.png");
    await act(async () => uploads[0]!.resolve(info("a.png")));
    await waitFor(() => expect(uploads).toHaveLength(2));
    expect(uploads[1]!.file.name).toBe("b.png");
    await act(async () => uploads[1]!.resolve(info("b.png")));
    await waitFor(() => expect(uploads).toHaveLength(3));
    await act(async () => uploads[2]!.resolve(info("c.png")));
    expect(result.current.ready.map((a) => a.name)).toEqual(["a.png", "b.png", "c.png"]);
  });

  it("refuses a file over the cap without uploading it, and says how large it is", () => {
    const { result, uploads } = setup();
    act(() => result.current.add([png("big.png", 41 * 1024 * 1024)]));
    expect(result.current.items[0]).toMatchObject({ status: "error", retryable: false, message: "big.png is 41.0 MB. The limit is 30 MB." });
    expect(result.current.failed).toBe(true);
    expect(uploads).toHaveLength(0);
  });

  it("accepts a file of exactly the cap", () => {
    const { result } = setup();
    act(() => result.current.add([png("edge.png", MAX_ATTACHMENT_BYTES)]));
    expect(result.current.items[0]!.status).toBe("uploading");
  });

  it("uploads a PDF and a text file as files, with no picture to show", async () => {
    const created: string[] = [];
    const original = URL.createObjectURL;
    URL.createObjectURL = (() => { created.push("url"); return "blob:x"; }) as typeof URL.createObjectURL;
    try {
      const { result, uploads } = setup();
      act(() => result.current.add([new File(["%PDF-"], "report.pdf", { type: "application/pdf" }), new File(["a,b"], "data.csv", { type: "text/csv" }), png("shot.png")]));
      expect(result.current.items.map((i) => [i.name, i.kind, i.previewUrl !== null])).toEqual([["report.pdf", "file", false], ["data.csv", "file", false], ["shot.png", "image", true]]);
      expect(created).toHaveLength(1);
      await waitFor(() => expect(uploads).toHaveLength(1));
      expect(uploads[0]!.file.name).toBe("report.pdf");
    } finally {
      URL.createObjectURL = original;
    }
  });

  it("refuses a file of a type that is not allowed, without uploading it", () => {
    const { result, uploads } = setup();
    act(() => result.current.add([new File(["x"], "run.exe", { type: "application/x-msdownload" })]));
    expect(result.current.items[0]).toMatchObject({ status: "error", retryable: false });
    expect(result.current.items[0]!.message).toBe("Draft can't send run.exe. Try an image, a PDF or a text file.");
    expect(uploads).toHaveLength(0);
  });

  it("keeps the first files that fit when too many are added, and shows one notice", () => {
    const { result } = setup();
    act(() => result.current.add([png("1.png"), png("2.png"), png("3.png")]));
    act(() => result.current.add([png("4.png"), png("5.png"), png("6.png"), png("7.png")]));
    expect(result.current.items.map((i) => i.name)).toEqual(["1.png", "2.png", "3.png", "4.png", "5.png"]);
    expect(result.current.full).toBe(true);
    expect(toastMessage).toHaveBeenCalledTimes(1);
    expect(toastMessage.mock.calls[0]![0]).toBe(ATTACHMENT_LIMIT_NOTICE);
    expect(toastMessage.mock.calls[0]![1]).toEqual({ id: "attachment-limit" });
  });

  it("shows no notice when the files fit exactly, and a notice again on another attempt past the limit", () => {
    const { result } = setup();
    act(() => result.current.add([1, 2, 3, 4, 5].map((n) => png(`${n}.png`))));
    expect(toastMessage).not.toHaveBeenCalled();
    act(() => result.current.add([png("6.png")]));
    act(() => result.current.add([png("7.png")]));
    expect(toastMessage).toHaveBeenCalledTimes(2);
    expect(result.current.items).toHaveLength(5);
  });

  it("ignores an empty add", () => {
    const { result } = setup();
    act(() => result.current.add([]));
    expect(result.current.items).toEqual([]);
    expect(toastMessage).not.toHaveBeenCalled();
  });

  it("shows a failed upload with the server's reason and lets the person try again", async () => {
    const { result, uploads, info } = setup();
    act(() => result.current.add([png("a.png")]));
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => uploads[0]!.reject(new Error("network")));
    expect(result.current.items[0]).toMatchObject({ status: "error", retryable: true, message: "Could not upload a.png." });
    act(() => result.current.retry(result.current.items[0]!.key));
    await waitFor(() => expect(uploads).toHaveLength(2));
    await act(async () => uploads[1]!.resolve(info("a.png")));
    expect(result.current.items[0]!.status).toBe("ready");
  });

  it("does not offer a retry when the server refused the file for good", async () => {
    const { result, uploads } = setup();
    act(() => result.current.add([png("a.png")]));
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => uploads[0]!.reject(new Error("unsupported_type")));
    expect(result.current.items[0]).toMatchObject({ status: "error", retryable: false });
    act(() => result.current.retry(result.current.items[0]!.key));
    expect(result.current.items[0]!.status).toBe("error");
  });

  it("says the session is full, without offering a retry, when it holds the most files", async () => {
    const { result, uploads } = setup();
    act(() => result.current.add([png("a.png")]));
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => uploads[0]!.reject(new Error("session_attachment_limit")));
    expect(result.current.items[0]).toMatchObject({ status: "error", retryable: false, message: `This session has reached its limit of ${MAX_SESSION_ATTACHMENTS} files. Start a new session to send more.` });
  });

  it("ignores the result of an upload whose file the person removed", async () => {
    const { result, uploads, info } = setup();
    act(() => result.current.add([png("a.png"), png("b.png")]));
    await waitFor(() => expect(uploads).toHaveLength(1));
    act(() => result.current.remove(result.current.items[0]!.key));
    await act(async () => uploads[0]!.resolve(info("a.png")));
    expect(result.current.items.map((i) => i.name)).toEqual(["b.png"]);
    await waitFor(() => expect(uploads).toHaveLength(2));
  });

  it("frees room when a file is removed, and clears everything after a send", async () => {
    const { result } = setup();
    act(() => result.current.add([1, 2, 3, 4, 5].map((n) => png(`${n}.png`))));
    act(() => result.current.remove(result.current.items[0]!.key));
    expect(result.current.full).toBe(false);
    act(() => result.current.clear());
    expect(result.current.items).toEqual([]);
    expect(result.current.ready).toEqual([]);
  });

  it("takes no files when the transport cannot upload, so nothing waits forever", () => {
    const hook = renderHook(() => useAttachments({} as LiveSessionsApi, "s1"));
    act(() => hook.result.current.add([png("a.png")]));
    expect(hook.result.current.items).toEqual([]);
    expect(hook.result.current.busy).toBe(false);
  });
});

describe("useAttachments before a session exists", () => {
  const holding = () => renderHook(() => useAttachments(null, null));

  it("checks and keeps files, uploads nothing, and is never busy", () => {
    const { result } = holding();
    act(() => result.current.add([png("a.png"), new File(["x"], "notes.txt")]));
    expect(result.current.items.map((i) => [i.name, i.status])).toEqual([["a.png", "held"], ["notes.txt", "held"]]);
    expect(result.current.held.map((f) => f.name)).toEqual(["a.png", "notes.txt"]);
    expect(result.current.ready).toEqual([]);
    expect(result.current.busy).toBe(false);
    expect(result.current.failed).toBe(false);
  });

  it("still refuses a file that is too large or the wrong type, and keeps only the good ones as held", () => {
    const { result } = holding();
    act(() => result.current.add([png("big.png", 41 * 1024 * 1024), new File(["x"], "run.exe"), png("ok.png")]));
    expect(result.current.failed).toBe(true);
    expect(result.current.held.map((f) => f.name)).toEqual(["ok.png"]);
    expect(result.current.items.find((i) => i.name === "big.png")!.message).toBe("big.png is 41.0 MB. The limit is 30 MB.");
  });

  it("keeps the first five and shows the one notice, as with a session", () => {
    const { result } = holding();
    act(() => result.current.add([1, 2, 3, 4, 5, 6, 7].map((n) => png(`${n}.png`))));
    expect(result.current.held).toHaveLength(5);
    expect(toastMessage).toHaveBeenCalledTimes(1);
  });

  it("drops a held file when it is removed, and all of them on clear", () => {
    const { result } = holding();
    act(() => result.current.add([png("a.png"), png("b.png")]));
    act(() => result.current.remove(result.current.items[0]!.key));
    expect(result.current.held.map((f) => f.name)).toEqual(["b.png"]);
    act(() => result.current.clear());
    expect(result.current.held).toEqual([]);
  });

  it("keeps held files for a named draft when the screen unmounts and mounts again", () => {
    const first = renderHook(() => useAttachments(null, null, "new-session"));
    act(() => first.result.current.add([png("a.png")]));
    first.unmount();
    const second = renderHook(() => useAttachments(null, null, "new-session"));
    expect(second.result.current.held.map((f) => f.name)).toEqual(["a.png"]);
    const other = renderHook(() => useAttachments(null, null, "another"));
    expect(other.result.current.held).toEqual([]);
  });

  it("removes a file through a screen that has unmounted without bringing back the others", () => {
    const first = renderHook(() => useAttachments(null, null, "new-session"));
    act(() => first.result.current.add([png("a.png"), png("b.png")]));
    const keyOfA = first.result.current.items[0]!.key;
    const staleRemove = first.result.current.remove;
    first.unmount();
    const second = renderHook(() => useAttachments(null, null, "new-session"));
    act(() => second.result.current.add([png("c.png")]));
    act(() => staleRemove(keyOfA));
    expect(second.result.current.held.map((f) => f.name)).toEqual(["b.png", "c.png"]);
  });

  it("discards only the held files an accepted start took", () => {
    const { result } = renderHook(() => useAttachments(null, null, "new-session"));
    const sent = png("sent.png");
    act(() => result.current.add([sent, png("next.png")]));
    act(() => discardHeldAttachments("new-session", [sent]));
    expect(result.current.held.map((f) => f.name)).toEqual(["next.png"]);
  });
});
