import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import * as sharedUi from "draft-shared-ui";

let homeProps: { onOpenSession: (id: string) => void } | null = null;
mock.module("draft-shared-ui", () => ({
  ...sharedUi,
  HomeView: (props: { onOpenSession: (id: string) => void }) => {
    homeProps = props;
    return null;
  },
}));
mock.module("../../liveSessionsApi", () => ({ liveSessionsApi: {} }));
mock.module("../../rpc", () => ({ rpc: { request: {} } }));
mock.module("../../hooks/useWebAppUrl", () => ({ useWebAppUrl: () => "" }));
mock.module("../../DesktopQueryProvider", () => ({ useWorkspaceKey: () => "ws-1" }));

const { HomeScreen } = await import("./HomeScreen");

test("opening a session from Home passes that session's id to the Sessions tab", () => {
  const onOpenSession = mock((_id: string) => {});
  renderToStaticMarkup(<HomeScreen onOpenSession={onOpenSession} onNewSession={() => {}} onViewSessions={() => {}} onOpenConnections={() => {}} onOpenRoutines={() => {}} onOpenActivity={() => {}} />);
  homeProps!.onOpenSession("session-7");
  expect(onOpenSession).toHaveBeenCalledWith("session-7");
});
