import { expect, it, spyOn } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { IMAGES_ONLY_NOTICE, useAttachments } from "./useAttachments";

it("leaves other files out and says why where only images are taken", () => {
  const message = spyOn(toast, "message");
  const { result } = renderHook(() => useAttachments({ uploadAttachment: () => new Promise(() => {}) }, "images-only", undefined, true));
  act(() => result.current.add([new File(["x"], "notes.pdf"), new File(["x"], "shot.png")]));
  expect(result.current.items.map((item) => item.name)).toEqual(["shot.png"]);
  expect(result.current.failed).toBe(false);
  expect(message).toHaveBeenCalledWith(IMAGES_ONLY_NOTICE, expect.anything());
  message.mockRestore();
});
