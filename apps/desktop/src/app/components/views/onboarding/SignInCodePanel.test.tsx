import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SignInCodePanel } from "./SignInCodePanel";

describe("SignInCodePanel", () => {
  test("shows the confirm code and the instruction to type it in the browser", () => {
    const html = renderToStaticMarkup(<SignInCodePanel confirmCode="K7M-4QX" onCancel={() => {}} />);
    expect(html).toContain("K7M-4QX");
    expect(html).toContain("Type this code on the page that opened in your browser.");
    expect(html).toContain("Cancel and start over");
  });

  test("falls back to a plain message when no code arrived", () => {
    const html = renderToStaticMarkup(<SignInCodePanel confirmCode={null} onCancel={() => {}} />);
    expect(html).toContain("Finish signing in in your browser.");
    expect(html).not.toContain("Type this code");
  });
});
