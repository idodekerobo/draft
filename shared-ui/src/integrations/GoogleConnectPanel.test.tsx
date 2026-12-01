import { afterEach, describe, expect, it, mock } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IntegrationActionsProvider } from "./IntegrationActionsContext";
import { GoogleConnectPanel } from "./GoogleConnectPanel";
import type { IntegrationActions } from "../types";

afterEach(cleanup);

function renderPanel(props: Partial<Parameters<typeof GoogleConnectPanel>[0]> = {}) {
  const startGoogleConnect = mock(async () => ({ ok: true, code: "c1", authUrl: "https://accounts.google.com/x" }));
  const actions = {
    track: mock(() => {}),
    openUrl: () => {},
    startGoogleConnect,
    pollGoogleConnect: async () => ({ ok: true, status: "connected" }),
  } as unknown as IntegrationActions;
  const onDone = mock(() => {});
  render(
    <IntegrationActionsProvider actions={actions}>
      <GoogleConnectPanel product="google" classPrefix="ui-panel" onStatusRefresh={async () => true} onDone={onDone} {...props} />
    </IntegrationActionsProvider>,
  );
  return { startGoogleConnect, onDone, track: actions.track as ReturnType<typeof mock> };
}

const box = (name: string) => screen.getByRole("checkbox", { name: new RegExp(name) }) as HTMLInputElement;

describe("GoogleConnectPanel with product google", () => {
  it("starts with Gmail and Google Drive both ticked, and says what each does", () => {
    renderPanel();
    expect(box("Gmail").checked).toBe(true);
    expect(box("Google Drive").checked).toBe(true);
    expect(screen.getByText(/Private to you/)).toBeTruthy();
    expect(screen.getByText(/into company context/)).toBeTruthy();
  });

  it("asks Google for both products by default", async () => {
    const { startGoogleConnect, onDone } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Connect with Google" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(startGoogleConnect).toHaveBeenCalledWith({ products: ["gmail", "google_drive"] });
  });

  it("asks only for the products left ticked", async () => {
    const { startGoogleConnect, onDone } = renderPanel();
    fireEvent.click(box("Gmail"));
    fireEvent.click(screen.getByRole("button", { name: "Connect with Google" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(startGoogleConnect).toHaveBeenCalledWith({ products: ["google_drive"] });
  });

  it("blocks the button and says why when nothing is ticked", () => {
    renderPanel();
    fireEvent.click(box("Gmail"));
    fireEvent.click(box("Google Drive"));
    expect((screen.getByRole("button", { name: "Connect with Google" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Choose at least one to continue.")).toBeTruthy();
  });

  it("reconnects without the choice, for the products already connected", async () => {
    const { startGoogleConnect, onDone } = renderPanel({ needsReconnect: true, reconnectProducts: ["gmail"] });
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect with Google" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(startGoogleConnect).toHaveBeenCalledWith({ products: ["gmail"] });
  });
});
