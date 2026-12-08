import { afterEach, describe, expect, it, mock } from "bun:test";
import { cleanup, screen } from "@testing-library/react";
import { render } from "../test-render";
import { IntegrationActionsProvider } from "./IntegrationActionsContext";
import { SlackChannelPicker } from "./SlackChannelPicker";
import type { IntegrationActions } from "../types";

afterEach(cleanup);

const withActions = (listSlackChannels: IntegrationActions["listSlackChannels"], props: Partial<Parameters<typeof SlackChannelPicker>[0]> = {}) =>
  render(<IntegrationActionsProvider actions={{ listSlackChannels } as IntegrationActions}><SlackChannelPicker selected={[]} onChange={() => {}} {...props} /></IntegrationActionsProvider>);

describe("SlackChannelPicker", () => {
  it("loads the channels with the new token", async () => {
    const list = mock(async () => ({ ok: true, channels: [{ id: "c1", name: "general", memberCount: 3, isMember: false }] }));
    withActions(list as never, { botToken: "xoxb-1" });
    expect(await screen.findByText("#general")).toBeTruthy();
    expect(list).toHaveBeenCalledWith({ botToken: "xoxb-1" });
  });

  it("asks to connect again, without a request, when there is no token to use", async () => {
    const list = mock(async () => ({ ok: true, channels: [] }));
    withActions(list as never);
    expect(await screen.findByText(/Connect Slack again/)).toBeTruthy();
    expect(list).not.toHaveBeenCalled();
  });

  it("shows the server's error", async () => {
    withActions((async () => ({ ok: false, error: "Slack said no" })) as never, { memberChannelIds: [] });
    expect(await screen.findByText(/Slack said no/)).toBeTruthy();
  });
});
