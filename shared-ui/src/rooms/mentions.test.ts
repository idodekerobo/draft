import { describe, expect, it } from "bun:test";
import { matchingPeople, mentionable, mentionedIds, mentionQuery } from "draft-core/rooms";
import { highlightMentions } from "./highlight";

const people = [{ id: "1", name: "Sam" }, { id: "2", name: "Sam Lee" }, { id: "3", name: "Ada" }];

describe("mentions", () => {
  it("offers everyone in a channel and only members in a chat, never yourself", () => {
    expect(mentionable({ kind: "channel", memberIds: [] }, people, "1").map((p) => p.id)).toEqual(["2", "3"]);
    expect(mentionable({ kind: "dm", memberIds: ["1", "3"] }, people, "1").map((p) => p.id)).toEqual(["3"]);
  });

  it("reads whole names, the longest first, and not inside code or an email address", () => {
    expect(mentionedIds("hi @Sam Lee", people)).toEqual(["2"]);
    expect(mentionedIds("@sam, and @Ada.", people).sort()).toEqual(["1", "3"]);
    expect(mentionedIds("`@Ada` mail@Ada @Adam", people)).toEqual([]);
  });

  it("finds the @ being typed and matches any part of a name", () => {
    expect(mentionQuery("hi @Sam L", 9)).toEqual({ start: 3, query: "Sam L" });
    expect(mentionQuery("mail@Sam", 8)).toBeNull();
    expect(matchingPeople(people, "le").map((p) => p.id)).toEqual(["2"]);
  });

  it("highlights text only, never a link or code", () => {
    expect(highlightMentions('<p>@Ada <a href="/@Ada">@Ada</a> <code>@Ada</code></p>', ["Ada"]))
      .toBe('<p><span class="ui-mention">@Ada</span> <a href="/@Ada">@Ada</a> <code>@Ada</code></p>');
  });
});
