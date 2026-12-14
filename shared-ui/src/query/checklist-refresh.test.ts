import { expect, mock, test } from "bun:test";
import { queryKeys } from "./keys";
import { makeQueryClient } from "./make-client";

async function setUp(complete: boolean) {
  const client = makeQueryClient();
  const getNeedsYou = mock(async () => ({ count: 0, rows: [], getStarted: { routine: false, meetingSource: false, knowledge: false, complete } }));
  await client.fetchQuery({ queryKey: queryKeys.needsYou("ws-1"), queryFn: getNeedsYou });
  client.setQueryData(queryKeys.connections("ws-1"), { connections: [] });
  return { client, getNeedsYou };
}

test("a new connection refetches an unfinished checklist with Home closed", async () => {
  const { client, getNeedsYou } = await setUp(false);
  client.setQueryData(queryKeys.connections("ws-1"), { connections: [{ provider: "gmail" }] });
  expect(getNeedsYou).toHaveBeenCalledTimes(2);
});

test("unchanged data, or a finished checklist, fetches nothing", async () => {
  const open = await setUp(false);
  open.client.setQueryData(queryKeys.connections("ws-1"), { connections: [] });
  expect(open.getNeedsYou).toHaveBeenCalledTimes(1);
  const done = await setUp(true);
  done.client.setQueryData(queryKeys.connections("ws-1"), { connections: [{ provider: "gmail" }] });
  expect(done.getNeedsYou).toHaveBeenCalledTimes(1);
});
