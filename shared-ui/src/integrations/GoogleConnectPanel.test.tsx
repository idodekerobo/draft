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

describe("GoogleConnectPanel", () => {
  it("offers no product choice and says one sign-in covers Gmail, Calendar and Drive", () => {
    renderPanel();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText(/One Google sign-in connects Gmail, Google Calendar and Google Drive/)).toBeTruthy();
  });

  it("starts one sign-in that asks for every product", async () => {
    const { startGoogleConnect, onDone } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Connect with Google" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(startGoogleConnect).toHaveBeenCalledWith();
  });

  it("reconnects through the same single sign-in from the Calendar row", async () => {
    const { startGoogleConnect, onDone } = renderPanel({ product: "calendar", needsReconnect: true });
    expect(screen.getByText(/Sign in again so your agent can use your calendar/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect with Google" }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(startGoogleConnect).toHaveBeenCalledWith();
  });
});
