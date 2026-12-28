import { afterEach, describe, expect, it, mock } from "bun:test";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "../test-render";
import { WebhookRows } from "./WebhookRows";
import type { WebhooksApi, WebhooksOverview } from "./webhooks-api";

const channels = [{ id: "c1", name: "tiktok" }, { id: "c2", name: "product" }];
const hook = { id: "w1", name: "Flooently", roomId: "c1", channel: "tiktok", url: "https://api.test/webhooks/rooms/w1", createdBy: "Ada", createdAt: "2026-12-28T10:00:00Z", lastUsedAt: null };

function setup(overview: WebhooksOverview) {
  let held = overview;
  const api: WebhooksApi = {
    load: mock(async () => held),
    create: mock(async (input) => { held = { ...held, webhooks: [hook] }; return { id: "w1", name: input.name, channel: "tiktok", url: hook.url, secret: "draft_whs_abc" }; }),
    revoke: mock(async () => { held = { ...held, webhooks: [] }; }),
  };
  render(<ul><WebhookRows api={api} /></ul>);
  return api;
}

afterEach(cleanup);

describe("WebhookRows", () => {
  it("creates a webhook and shows its secret until Done", async () => {
    const api = setup({ webhooks: [], channels });
    fireEvent.click(await screen.findByRole("button", { name: "New webhook" }));
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: " Flooently " } });
    fireEvent.click(screen.getByRole("button", { name: "Channel" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /# product/ }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("draft_whs_abc")).toBeTruthy();
    expect(api.create).toHaveBeenCalledWith({ roomId: "c2", name: "Flooently" });
    const prompt = document.querySelector(".ui-prompt")!.textContent!;
    expect(prompt).toContain("Secret: draft_whs_abc");
    expect(prompt).toContain("Draft (https://draftai.us) is the company brain");
    expect(prompt).toContain(`URL: ${hook.url}`);
    expect(await screen.findByText("Flooently → #tiktok")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("draft_whs_abc")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "New webhook" }));
  });

  it("closes the channel list on Escape before the form", async () => {
    setup({ webhooks: [], channels });
    fireEvent.click(await screen.findByRole("button", { name: "New webhook" }));
    const trigger = screen.getByRole("button", { name: "Channel" });
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByLabelText(/^Name/)).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByLabelText(/^Name/)).toBeNull();
  });

  it("revokes only after a second click", async () => {
    const api = setup({ webhooks: [hook], channels });
    fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
    expect(api.revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Revoke Flooently" }));
    await waitFor(() => expect(screen.queryByText("Flooently → #tiktok")).toBeNull(), { timeout: 5000 });
  }, 15_000);

  it("asks for a channel first", async () => {
    setup({ webhooks: [], channels: [] });
    expect(await screen.findByText("Create a channel first. A webhook posts into a channel.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New webhook" })).toBeNull();
  });
});
