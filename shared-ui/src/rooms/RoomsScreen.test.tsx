import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { ROOM_EVENTS, type Room, type RoomMessage, type RoomTopMessage } from "draft-core/rooms";
import { render } from "../test-render";
import { RoomsProvider } from "./RoomsProvider";
import { RoomsScreen } from "./RoomsScreen";
import { RoomsSidebar } from "./RoomsSidebar";
import type { RoomsApi } from "./types";

const ME = "u-me";
const message = (seq: number, over: Partial<RoomTopMessage> = {}): RoomTopMessage => ({
  id: `m${seq}`, roomId: "general", seq, changeSeq: seq, authorKind: "person", authorUserId: "u-sam", agentRunId: null, threadRootId: null, body: `message ${seq}`,
  metadata: {}, createdAt: "2026-12-24T10:00:00Z", editedAt: null, files: [], replyCount: 0, newReplies: 0, lastReplyAt: null, inThread: false, ...over,
});
const room = (over: Partial<Room> = {}): Room => ({
  id: "general", kind: "channel", name: "general", memberIds: [], createdAt: "2026-12-24T09:00:00Z", lastSeq: 1, lastChangeSeq: 1, lastMessageAt: null, seenThroughSeq: 1, unread: 0, hasThreadNews: false, messages: [message(1)], ...over,
});
const people = [{ id: ME, name: "Ada" }, { id: "u-sam", name: "Sam" }, { id: "u-lee", name: "Lee" }] as never;

let emit: (event: string, payload?: unknown) => void = () => {};
function setup(over: Partial<RoomsApi> = {}, selectedId: string | null = "general", rooms: Room[] = [room()]) {
  const api: RoomsApi = {
    list: mock(async () => ({ rooms, people })),
    get: mock(async () => rooms[0]!),
    create: mock(async () => room({ id: "new", name: "launch", messages: [], lastSeq: 0, lastChangeSeq: 0 })),
    older: mock(async () => []),
    replies: mock(async () => []),
    send: mock(async (roomId, sent) => ({ ...message(2, { id: sent.id, body: sent.body, authorUserId: ME, roomId, threadRootId: sent.threadRootId }) }) as RoomMessage),
    edit: mock(async (_roomId, id, body) => message(1, { id, body, authorUserId: ME, changeSeq: 2, editedAt: "2026-12-24T10:05:00Z" }) as RoomMessage),
    setNotifyLevel: async () => {},
    react: mock(async (_roomId, id) => message(1, { id }) as RoomMessage),
    markRead: mock(async () => {}),
    setNotifyLevel: mock(async () => {}),
    upload: mock(async () => ({ id: "f1", name: "a.png", mime: "image/png", sizeBytes: 1, metadata: {} })),
    fileUrls: mock(async () => ({})),
    watch: ((_topic: string, onEvent: typeof emit) => { emit = onEvent; return () => {}; }) as RoomsApi["watch"],
    ...over,
  };
  const onSelect = mock((_id: string | null) => {});
  render(<RoomsProvider api={api} workspaceId="w1" viewerId={ME}><RoomsScreen selectedId={selectedId} onSelect={onSelect} /></RoomsProvider>);
  return { api, onSelect };
}
const type = (text: string, label = /^Message/) => {
  const box = screen.getByLabelText(label);
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
};

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("sending", () => {
  it("shows an image thumbnail before sending and clears it before the server answers", async () => {
    let answer!: (saved: RoomMessage) => void;
    const send = mock((_room: string, _sent: { id: string; fileIds: string[] }) =>
      new Promise<RoomMessage>((resolve) => { answer = resolve; }));
    setup({ send });
    const box = await screen.findByLabelText(/^Message/);
    const form = box.closest("form")!;
    fireEvent.paste(box, { clipboardData: { files: [new File(["png"], "a.png", { type: "image/png" })] } });
    const button = within(form).getByRole("button", { name: "Send" }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(form.querySelector("img")?.getAttribute("src")).toStartWith("blob:");
    fireEvent.click(button);
    expect(form.querySelector("img")).toBeNull();
    expect(within(form).queryByText("a.png")).toBeNull();
    const sent = send.mock.calls[0]![1];
    expect(sent.fileIds).toEqual(["f1"]);
    await act(async () => answer(message(2, { id: sent.id, authorUserId: ME })));
  });

  it("shows your message before the server answers, once", async () => {
    let answer = (_: RoomMessage) => {};
    const { api } = setup({ send: mock(() => new Promise<RoomMessage>((resolve) => { answer = resolve; })) });
    await screen.findByText("message 1");
    type("hello team");
    expect(await screen.findByText("hello team")).toBeTruthy();
    const sent = (api.send as ReturnType<typeof mock>).mock.calls[0]![1] as { id: string };
    const saved = message(2, { id: sent.id, body: "hello team", authorUserId: ME });
    // The live update can arrive before the answer to the request.
    act(() => emit(ROOM_EVENTS.message, saved));
    await act(async () => answer(saved));
    expect(screen.getAllByText("hello team")).toHaveLength(1);
  });

  it("keeps a message that failed, and sends the same one again", async () => {
    let fail = true;
    const send = mock(async (_room: string, sent: { id: string; body: string }) => {
      if (fail) throw new Error("network");
      return message(2, { id: sent.id, body: sent.body, authorUserId: ME }) as RoomMessage;
    });
    setup({ send });
    await screen.findByText("message 1");
    type("important");
    fail = false;
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryAllByText(/Not sent/).length).toBe(0));
    expect(send.mock.calls[0]![1].id).toBe(send.mock.calls[1]![1].id);
    expect(screen.getAllByText("important")).toHaveLength(1);
  });

  it("never blinks out while the saved copy replaces it, even after a missed update", async () => {
    let deliverRoom = (_: Room) => {};
    const saved: RoomTopMessage[] = [message(1), message(2, { body: "missed one" })];
    setup({
      send: mock(async (_room, sent) => { saved.push(message(3, { id: sent.id, body: sent.body, authorUserId: ME })); return saved[2]!; }),
      get: mock(() => new Promise<Room>((resolve) => { deliverRoom = resolve; })),
    });
    await screen.findByText("message 1");
    const counts: number[] = [];
    type("steady");
    await screen.findByText("steady");
    const observer = new MutationObserver(() => counts.push(screen.queryAllByText("steady").length));
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.getAllByText("steady")).toHaveLength(1);
    await act(async () => { deliverRoom(room({ lastSeq: 3, lastChangeSeq: 3, messages: saved })); await new Promise((resolve) => setTimeout(resolve, 20)); });
    observer.disconnect();
    expect(screen.getByText("missed one")).toBeTruthy();
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.every((count) => count === 1)).toBe(true);
  });

  it("keeps an unsent draft for its room", async () => {
    setup();
    fireEvent.change(await screen.findByLabelText(/^Message/), { target: { value: "half a thought" } });
    cleanup();
    setup();
    expect((await screen.findByLabelText(/^Message/) as HTMLTextAreaElement).value).toBe("half a thought");
  });
});

describe("receiving", () => {
  it("adds a teammate's message without another request", async () => {
    const { api } = setup();
    await screen.findByText("message 1");
    act(() => emit(ROOM_EVENTS.message, message(2, { body: "from Sam" })));
    expect(await screen.findByText("from Sam")).toBeTruthy();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.get).not.toHaveBeenCalled();
  });

  it("fetches the room once when an update was missed", async () => {
    const { api } = setup({ get: mock(async () => room({ lastSeq: 3, lastChangeSeq: 3, messages: [message(1), message(2, { body: "missed one" }), message(3)] })) });
    await screen.findByText("message 1");
    act(() => emit(ROOM_EVENTS.message, message(3)));
    expect(await screen.findByText("missed one")).toBeTruthy();
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it("counts unread for a room that is not open", async () => {
    setup({}, null);
    await screen.findByText("# general");
    act(() => emit(ROOM_EVENTS.message, message(2)));
    expect(await screen.findByLabelText("1 unread")).toBeTruthy();
  });
});

it("opens a thread and replies in it", async () => {
  const { api } = setup({ replies: mock(async () => [message(2, { threadRootId: "m1", body: "first reply" }) as RoomMessage]) }, "general", [room({ lastSeq: 2, lastChangeSeq: 2, messages: [message(1, { replyCount: 1, newReplies: 1 })] })]);
  fireEvent.click(await screen.findByText(/1 new reply/));
  const thread = screen.getByRole("complementary", { name: "Thread" });
  expect(await within(thread).findByText("first reply")).toBeTruthy();
  type("on it", /^Reply$/);
  expect((api.send as ReturnType<typeof mock>).mock.calls[0]![1]).toMatchObject({ body: "on it", threadRootId: "m1" });
});

it("lets you edit only your own messages, and marks the edit", async () => {
  setup({}, "general", [room({ messages: [message(1, { authorUserId: ME })] })]);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Edit message"), { target: { value: "better words" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("edited")).toBeTruthy();
  expect(screen.getByText("better words")).toBeTruthy();
  cleanup();
  setup();
  await screen.findByText("message 1");
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
});

it("shows who an agent posted for, so its words never look typed by a person", async () => {
  setup({}, "general", [room({ messages: [message(1, { authorKind: "agent", authorUserId: ME, agentRunId: "run" }), message(2, { authorKind: "agent", authorUserId: "u-sam" })] })]);
  expect(await screen.findByText("Draft, for Ada")).toBeTruthy();
  expect(screen.getByText("Sam's agent")).toBeTruthy();
});

it("names the outside app that posted, and keeps two apps apart", async () => {
  const app = (seq: number, appName: string) => message(seq, { authorKind: "agent", authorUserId: null, metadata: { appName } });
  setup({}, "general", [room({ messages: [app(1, "Flooently"), app(2, "Flooently"), app(3, "Deploys")] })]);
  expect(await screen.findByText("Flooently")).toBeTruthy();
  expect(screen.getAllByText("Flooently")).toHaveLength(1);
  expect(screen.getByText("Deploys")).toBeTruthy();
  expect(screen.getAllByText("App")).toHaveLength(2);
});

it("tags an agent's message, and never a person's", async () => {
  setup({}, "general", [room({ messages: [message(1), message(2, { authorKind: "agent", authorUserId: null })] })]);
  expect(await screen.findByText("Agent")).toBeTruthy();
  expect(screen.getAllByText("Agent")).toHaveLength(1);
  expect(screen.queryByText("App")).toBeNull();
});

it("creates a group chat with the people picked and a name", async () => {
  const { api, onSelect } = setup();
  await screen.findByText("message 1");
  fireEvent.click(screen.getByRole("button", { name: "New chat" }));
  fireEvent.click(screen.getByRole("button", { name: "People" }));
  fireEvent.click(screen.getByLabelText("Sam"));
  expect(screen.queryByLabelText("Name")).toBeNull();
  fireEvent.click(screen.getByLabelText("Lee"));
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "launch" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create" })));
  expect(api.create).toHaveBeenCalledWith({ kind: "dm", name: "launch", memberIds: ["u-sam", "u-lee"] });
  expect(onSelect).toHaveBeenCalledWith("new");
});

it("offers Retry when the rooms do not load", async () => {
  let fail = true;
  setup({ list: mock(async () => { if (fail) throw new Error("network"); return { rooms: [room()], people }; }) }, null);
  const retry = await screen.findByRole("button", { name: "Retry" });
  fail = false;
  fireEvent.click(retry);
  expect(await screen.findByText("# general")).toBeTruthy();
});

describe("sidebar", () => {
  const rooms = [room({ id: "quiet", name: "quiet", messages: [] }), room({ id: "busy", name: "busy", unread: 2, messages: [] })];
  const mount = () => {
    const onSelect = mock((_id: string) => {});
    const api = { list: async () => ({ rooms, people }), watch: () => () => {} } as unknown as RoomsApi;
    render(<RoomsProvider api={api} workspaceId="w1" viewerId={ME}><RoomsSidebar selectedId={null} onSelect={onSelect} /></RoomsProvider>);
    return onSelect;
  };

  it("opens a room in one click", async () => {
    const onSelect = mount();
    fireEvent.click(await screen.findByText("# quiet"));
    expect(onSelect).toHaveBeenCalledWith("quiet");
  });

  it("renders the headers before rooms load and only shows loading under open sections", () => {
    const api = { list: () => new Promise(() => {}), watch: () => () => {} } as unknown as RoomsApi;
    render(<RoomsProvider api={api} workspaceId="w1" viewerId={ME}><RoomsSidebar selectedId={null} onSelect={() => {}} /></RoomsProvider>);

    const channels = screen.getByRole("button", { name: "Channels" });
    expect(screen.getByRole("button", { name: "Chats" })).toBeTruthy();
    expect(screen.getByRole("status", { name: "Loading channels" })).toBeTruthy();
    expect(screen.getByRole("status", { name: "Loading chats" })).toBeTruthy();
    fireEvent.click(channels);
    expect(channels.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("status", { name: "Loading channels" })).toBeNull();
    expect(screen.getByRole("status", { name: "Loading chats" })).toBeTruthy();
  });

  it("keeps unread rooms in view when a section is closed, and remembers it", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Channels" }));
    expect(screen.queryByText("# quiet")).toBeNull();
    expect(screen.getByText("# busy")).toBeTruthy();
    cleanup();
    mount();
    expect(await screen.findByText("# busy")).toBeTruthy();
    expect(screen.queryByText("# quiet")).toBeNull();
  });

  it("starts the new chat dialog on the section's kind", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "New chat" }));
    expect(screen.getByRole("button", { name: "People" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("reactions", () => {
  const liked = [{ emoji: "👍", userIds: ["u-sam"], agentUserIds: ["u-sam"] }];
  const withLikes = () => [room({ messages: [message(1, { reactions: liked })] })];
  const answer = (userIds: string[]) => message(1, { changeSeq: 2, reactions: [{ emoji: "👍", userIds, agentUserIds: ["u-sam"] }] }) as RoomMessage;

  it("names who reacted, agents apart, and adds and removes your own", async () => {
    const react = mock(async (_room: string, _id: string, _emoji: string, on: boolean) => answer(on ? ["u-sam", ME] : ["u-sam"]));
    setup({ react }, "general", withLikes());
    const pill = await screen.findByRole("button", { name: "👍, 2 reactions: Sam, Sam's agent" });
    expect(pill.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { fireEvent.click(pill); });
    const mine = await screen.findByRole("button", { name: "👍, 3 reactions: Sam, You, Sam's agent" });
    expect(react.mock.calls[0]).toEqual(["general", "m1", "👍", true]);
    await act(async () => { fireEvent.click(mine); });
    expect(react.mock.calls[1]).toEqual(["general", "m1", "👍", false]);
  });

  it("takes back a reaction that could not be saved", async () => {
    setup({ react: mock(async () => { throw new Error("network"); }) }, "general", withLikes());
    const pill = await screen.findByRole("button", { name: /^👍, 2 reactions/ });
    await act(async () => { fireEvent.click(pill); });
    await waitFor(() => expect(pill.getAttribute("aria-label")).toBe("👍, 2 reactions: Sam, Sam's agent"));
  });

  it("shows a reaction from a live update", async () => {
    setup({}, "general", withLikes());
    await screen.findByText("message 1");
    act(() => emit(ROOM_EVENTS.message, answer(["u-sam", "u-lee"])));
    expect(await screen.findByRole("button", { name: "👍, 3 reactions: Sam, Lee, Sam's agent" })).toBeTruthy();
  });

  it("reacts from the toolbar, which only adds", async () => {
    const { api } = setup();
    await screen.findByText("message 1");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "React with 👀" })); });
    expect((api.react as ReturnType<typeof mock>).mock.calls[0]).toEqual(["general", "m1", "👀", true]);
  });

  it("keeps your reaction when you add one you already have", async () => {
    const { api } = setup({}, "general", [room({ messages: [message(1, { reactions: [{ emoji: "👍", userIds: [ME], agentUserIds: [] }] })] })]);
    await screen.findByText("message 1");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "React with 👍" })); });
    expect(api.react).not.toHaveBeenCalled();
  });

  it("picks from the picker, then closes it", async () => {
    const { api } = setup();
    await screen.findByText("message 1");
    fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
    const picker = screen.getByRole("dialog", { name: "Choose an emoji" });
    expect(await within(picker).findByRole("button", { name: "Flags" })).toBeTruthy();
    await act(async () => { fireEvent.click(within(within(picker).getByRole("group", { name: "Frequently used" })).getByRole("button", { name: "🎉" })); });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((api.react as ReturnType<typeof mock>).mock.calls[0]).toEqual(["general", "m1", "🎉", true]);
  });
});
