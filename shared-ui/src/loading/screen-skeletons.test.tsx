import { afterEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { ActivityPanel } from "../activity/ActivityPanel";
import { NeedsYouPanel } from "../home/NeedsYouPanel";
import { DraftApiProvider, type DraftApi } from "../query/api";
import { RoutinesPanel } from "../routines/RoutinesPanel";

afterEach(cleanup);

// Every request hangs, so each screen stays on its first load.
const hanging = new Proxy({}, { get: () => () => new Promise(() => {}) }) as DraftApi;

function show(screenUnderTest: ReactNode) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DraftApiProvider api={hanging}>{screenUnderTest}</DraftApiProvider>
    </QueryClientProvider>,
  );
}

const nothing = () => {};

test.each([
  ["Loading activity", <ActivityPanel workspaceId="ws-1" onFixInConnections={nothing} onOpenRoutine={nothing} onOpenRun={nothing} />],
  ["Loading routines", <RoutinesPanel workspaceId="ws-1" />],
  ["Loading what needs you", <NeedsYouPanel workspaceId="ws-1" onOpenSession={nothing} onOpenRun={nothing} onOpenConnections={nothing} onOpenRoutines={nothing} />],
])("%s shows a skeleton until data arrives", (label, element) => {
  show(element);
  expect(screen.getByRole("status", { name: label })).toBeTruthy();
});
