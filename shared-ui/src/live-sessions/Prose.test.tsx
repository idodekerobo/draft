import { afterEach, describe, expect, it, mock } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderMarkdown } from "../context/markdown";
import { LiveText } from "./LiveText";
import { Prose } from "./Prose";

afterEach(cleanup);

const HTML = renderMarkdown("Intro\n\n```sh\nbun test\nbun build\n```\n");

function stubClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

describe("Prose code copy", () => {
  it("copies the exact code text and shows Copied", async () => {
    const write = mock(async (_text: string) => {});
    stubClipboard(write);
    render(<Prose html={HTML} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy());
    expect(write.mock.calls[0]?.[0]).toBe("bun test\nbun build\n");
  });

  it("leaves the button alone when the clipboard rejects", async () => {
    const write = mock(async (_text: string) => { throw new Error("blocked"); });
    stubClipboard(write);
    render(<Prose html={HTML} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(write).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
  });

  it("works inside a streaming reply", async () => {
    const write = mock(async (_text: string) => {});
    stubClipboard(write);
    render(<LiveText text={"```js\nlet a = 1;\n```\n"} />);
    const button = await screen.findByRole("button", { name: "Copy code" });
    fireEvent.click(button);
    await waitFor(() => expect(write).toHaveBeenCalled());
    expect(write.mock.calls[0]?.[0]).toContain("let a = 1;");
  });
});
