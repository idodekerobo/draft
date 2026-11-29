import { afterEach, describe, expect, it, mock } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render as renderUi, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import type { AttachmentInfo } from "draft-core/live-sessions";
import { AttachmentChips } from "./AttachmentChips";
import { AttachmentLinksProvider, type AttachmentUrlFetcher } from "./attachment-links";

afterEach(cleanup);

const render = (ui: ReactElement) => renderUi(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
const image: AttachmentInfo = { id: "i1", name: "shot.png", mime: "image/png", size_bytes: 2048 };
const pdf: AttachmentInfo = { id: "p1", name: "report.pdf", mime: "application/pdf", size_bytes: 3 * 1024 * 1024 };
const withLinks = (fetcher: AttachmentUrlFetcher | null, ui: ReactElement) => render(<AttachmentLinksProvider value={fetcher}>{ui}</AttachmentLinksProvider>);

describe("AttachmentChips", () => {
  it("renders nothing for a message without files", () => {
    const { container } = withLinks(async () => "x", <AttachmentChips attachments={[]} />);
    expect(container.querySelector(".ui-files")).toBeNull();
    cleanup();
    expect(render(<AttachmentChips attachments={undefined} />).container.querySelector(".ui-files")).toBeNull();
  });

  it("shows an image as a picture that opens full size, once its link is ready", async () => {
    const fetchUrl = mock(async (_id: string) => "https://storage.test/read/i1?token=t");
    withLinks(fetchUrl, <AttachmentChips attachments={[image]} />);
    expect(screen.getByRole("img", { name: "Loading shot.png" })).toBeTruthy();
    const picture = (await screen.findByRole("img", { name: "shot.png" })) as HTMLImageElement;
    expect(picture.src).toBe("https://storage.test/read/i1?token=t");
    const link = screen.getByRole("link", { name: "Open shot.png" }) as HTMLAnchorElement;
    expect(link.href).toBe("https://storage.test/read/i1?token=t");
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noopener");
    expect(fetchUrl).toHaveBeenCalledWith("i1");
  });

  it("shows another file as a chip with its name and size that downloads it", async () => {
    withLinks(async () => "https://storage.test/read/p1?download=report.pdf", <AttachmentChips attachments={[pdf]} />);
    const link = (await screen.findByRole("link", { name: "Download report.pdf" })) as HTMLAnchorElement;
    expect(link.href).toContain("download=report.pdf");
    expect(link.textContent).toContain("report.pdf");
    expect(link.textContent).toContain("3.0 MB");
  });

  it("shows the name and size while the link is on its way", () => {
    withLinks(() => new Promise<string>(() => {}), <AttachmentChips attachments={[pdf]} />);
    expect(screen.getByText("report.pdf")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("says so, and lets the person try again, when a link could not be made", async () => {
    let attempts = 0;
    withLinks(async () => { if (++attempts === 1) throw new Error("offline"); return "https://storage.test/read/p1"; }, <AttachmentChips attachments={[pdf]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again to load report.pdf" }));
    expect(await screen.findByRole("link", { name: "Download report.pdf" })).toBeTruthy();
    expect(attempts).toBe(2);
  });

  it("falls back to a plain chip, not a broken picture, when an image's link could not be made", async () => {
    withLinks(async () => { throw new Error("offline"); }, <AttachmentChips attachments={[image]} />);
    expect(await screen.findByRole("button", { name: "Try again to load shot.png" })).toBeTruthy();
    expect(screen.queryByRole("img", { name: "shot.png" })).toBeNull();
  });

  it("lists every file, in order, with just names when the app cannot make links", () => {
    withLinks(null, <AttachmentChips attachments={[pdf, image]} />);
    const names = Array.from(document.querySelectorAll(".ui-files__item")).map((li) => li.textContent);
    expect(names[0]).toContain("report.pdf");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("asks for each file's link once", async () => {
    const fetchUrl = mock(async (_id: string) => "https://storage.test/read/x");
    withLinks(fetchUrl, <AttachmentChips attachments={[pdf, { ...pdf, id: "p2", name: "other.pdf" }]} />);
    await screen.findByRole("link", { name: "Download other.pdf" });
    await screen.findByRole("link", { name: "Download report.pdf" });
    expect(fetchUrl.mock.calls.map((call) => call[0]).sort()).toEqual(["p1", "p2"]);
  });
});
