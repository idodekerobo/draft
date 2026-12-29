// Makes a throwaway team on staging to try the iPhone app with: two people, rooms, a long history, context and to-dos.
// Make: bun --env-file=.env.staging run apps/ios/scripts/seed.ts
// Delete: bun --env-file=.env.staging run apps/ios/scripts/seed.ts --delete
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { serviceClient as db } from "../../../backend/src/db/client";
import { saveCredential } from "../../../backend/src/credentials/harness-credential";
import { claudeCredentialRules } from "../../../core/src/harnesses/claude/credential";
import { canonicalDocumentsHash } from "../../../backend/src/metaharness/context/context-version-files";

const root = new URL("../../../", import.meta.url).pathname;
const file = `${root}apps/ios/build/test-team.json`;
const urlIn = (name: string) => readFileSync(`${root}${name}`, "utf8").match(/^SUPABASE_URL=["']?([^"'\s]+)/m)?.[1];
if (process.env.SUPABASE_URL !== urlIn(".env.staging")) throw new Error("This script runs on staging only.");

type Team = { organizationId: string; workspaceId: string; password: string; people: { id: string; name: string; email: string }[]; rooms: Record<string, string> };

async function row(table: string, values: Record<string, unknown>) {
  const { data, error } = await db.from(table).insert(values).select().single();
  if (error) throw new Error(`${table}: ${error.message}`);
  return data;
}

async function remove() {
  const team = JSON.parse(readFileSync(file, "utf8")) as Team;
  const { data } = await db.from("room_files").select("storage_path").eq("workspace_id", team.workspaceId);
  if (data?.length) await db.storage.from("room-files").remove(data.map((one) => one.storage_path));
  // Runs hold on to the context version and the routine they used, so they go before the workspace does.
  for (const [table, one] of [["agent_event_inbox", "all"], ["agent_runs", "steps"], ["agent_runs", "runs"], ["sessions", "all"], ["scheduled_tasks", "all"]] as const) {
    const all = db.from(table).delete().eq("workspace_id", team.workspaceId);
    const { error } = await (one === "steps" ? all.not("parent_run_id", "is", null) : all);
    if (error) throw error;
  }
  // People first: an organization that still has people cannot be deleted.
  for (const person of team.people) {
    const { error } = await db.auth.admin.deleteUser(person.id);
    if (error && error.status !== 404) throw error;
  }
  const { error } = await db.from("organizations").delete().eq("id", team.organizationId);
  if (error) throw error;
  rmSync(file);
  console.log("Deleted the test team.");
}

async function make() {
  const suffix = crypto.randomUUID().slice(0, 8);
  const password = `${suffix}-Draft1!`;
  const organization = await row("organizations", { slug: `ios-${suffix}`, name: "Lantern Coffee" });
  const team = await row("teams", { organization_id: organization.id, slug: `ios-${suffix}`, name: "Lantern Coffee" });
  const workspace = await row("workspaces", { organization_id: organization.id, team_id: team.id, slug: `ios-${suffix}`, name: "Lantern Coffee" });
  const saved: Team = { organizationId: organization.id, workspaceId: workspace.id, password, people: [], rooms: {} };
  mkdirSync(`${root}apps/ios/build`, { recursive: true });
  // Written at each step, so a run that stops halfway can still be deleted.
  const keep = () => writeFileSync(file, JSON.stringify(saved, null, 2), { mode: 0o600 });
  keep();

  for (const [name, role] of [["Ada Obi", "owner"], ["Sam Reyes", "member"], ["Mina Park", "member"]] as const) {
    const email = `ios-${name.split(" ")[0]!.toLowerCase()}-${suffix}@example.test`;
    const made = await db.auth.admin.createUser({ email, email_confirm: true, password });
    if (made.error) throw made.error;
    saved.people.push({ id: made.data.user.id, name, email });
    keep();
    const { error } = await db.from("users").update({ organization_id: organization.id, primary_team_id: team.id, organization_role: role, status: "active", display_name: name, onboarding_completed_at: new Date().toISOString(), created_at: new Date(Date.now() - 90 * 86_400_000).toISOString() }).eq("id", made.data.user.id);
    if (error) throw error;
  }
  const [ada, sam, mina] = saved.people as [Team["people"][0], Team["people"][0], Team["people"][0]];

  const contents = {
    "company/index.md": "# Company\n\nLantern Coffee roasts in small batches and sells to **cafés** and at home.\n\n## What matters now\n\n- Open the second roastery\n- Keep every order on time\n",
    "product/index.md": "# Product\n\n| Blend | Roast | Price |\n| --- | --- | --- |\n| Harbor | Medium | $16 |\n| Night Shift | Dark | $17 |\n",
    "team/index.md": "# Team\n\n- **Ada Obi** runs the company\n- **Sam Reyes** runs the roastery\n- **Mina Park** runs wholesale\n",
    "priorities/index.md": "# Priorities\n\n1. Sign the lease for the second roastery\n2. Fix late deliveries\n",
    "memory/weeks/2026-12-21.md": "# Week of Dec 21\n\nThe team signed two new cafés.\n",
    "memory/days/2026-12-24.md": "# Dec 24\n\nSam moved the roaster service to January.\n",
  };
  const documents = Object.fromEntries(Object.entries(contents).map(([path, content]) => [path, { content, sha256: createHash("sha256").update(content).digest("hex") }]));
  const version = await row("workspace_context_versions", { workspace_id: workspace.id, version_number: 1, documents_json: documents, content_hash: canonicalDocumentsHash(documents as never), creation_reason: "seed", summary: "Test team" });
  const pointed = await db.from("workspaces").update({ current_context_version_id: version.id }).eq("id", workspace.id);
  if (pointed.error) throw pointed.error;

  type Line = { by: typeof ada | "agent"; body: string; replyTo?: number; minutesAgo: number };
  async function room(key: string, values: Record<string, unknown>, members: (typeof ada)[], lines: Line[], unreadForAda = 0) {
    const made = await row("rooms", { workspace_id: workspace.id, created_by_user_id: ada.id, last_seq: lines.length, last_change_seq: lines.length, updated_at: new Date(Date.now() - (lines.at(-1)?.minutesAgo ?? 0) * 60_000).toISOString(), ...values });
    saved.rooms[key] = made.id;
    keep();
    const ids = lines.map(() => crypto.randomUUID());
    const messages = lines.map((line, index) => ({
      id: ids[index], room_id: made.id, workspace_id: workspace.id, seq: index + 1, change_seq: index + 1, author_kind: line.by === "agent" ? "agent" : "person", author_user_id: line.by === "agent" ? ada.id : line.by.id,
      thread_root_id: line.replyTo === undefined ? null : ids[line.replyTo], body: line.body, created_at: new Date(Date.now() - line.minutesAgo * 60_000).toISOString(),
    }));
    // Replies point at earlier rows, so the pages go in order.
    for (let start = 0; start < messages.length; start += 1000) {
      const { error } = await db.from("room_messages").insert(messages.slice(start, start + 1000));
      if (error) throw error;
    }
    const { error } = await db.from("room_members").insert(members.map((one) => ({ room_id: made.id, workspace_id: workspace.id, user_id: one.id, seen_through_seq: one === ada ? lines.length - unreadForAda : lines.length })));
    if (error) throw error;
  }

  const words = ["Harbor", "beans", "roast", "invoice", "delivery", "café", "tasting", "label", "order", "warehouse", "Friday", "sample", "the new grinder", "green coffee", "schedule"];
  const pick = (index: number, step: number) => words[(index * 7 + step * 13 + ((index * step) % 5)) % words.length]!;
  const long: Line[] = Array.from({ length: 5000 }, (_, index) => {
    const by = [ada, sam, mina][(index * 5 + Math.floor(index / 3)) % 3]!;
    const minutesAgo = (5000 - index) * 11;
    if (index % 97 === 0) return { by, minutesAgo, body: `## Notes ${index}\n\n1. Check ${pick(index, 1)}\n2. Call the ${pick(index, 2)}\n\n> We agreed on **${pick(index, 3)}**` };
    if (index % 61 === 0) return { by, minutesAgo, body: `\`\`\`\norder ${index}\n  ${pick(index, 1)}: ${index % 40}\n\`\`\`` };
    if (index % 43 === 0) return { by, minutesAgo, body: `The ${pick(index, 1)} is late again. `.repeat(12).trim() };
    if (index % 23 === 0) return { by, minutesAgo, body: "👍" };
    return { by, minutesAgo, body: `${index + 1}: ${pick(index, 1)} and ${pick(index, 2)}${index % 4 ? "" : `, then ${pick(index, 3)} before noon if the truck comes on time`}` };
  });

  await room("general", { kind: "channel", name: "general" }, [ada, sam, mina], [
    { by: ada, minutesAgo: 1500, body: "Morning all. The lease for the second roastery is ready to sign." },
    { by: sam, minutesAgo: 1490, body: "Great news. I walked the site yesterday:\n\n- Power is fine\n- The door is **too narrow** for the roaster\n- See https://example.com/floor-plan" },
    { by: mina, minutesAgo: 1480, body: "Can we take the frame off for a day?", replyTo: 1 },
    { by: ada, minutesAgo: 1475, body: "Yes, the owner said that is fine.", replyTo: 1 },
    { by: "agent", minutesAgo: 60, body: "**Weekly summary**\n\n- Two cafés signed\n- Three deliveries were late\n- The roaster service moves to January" },
    { by: sam, minutesAgo: 20, body: "I'll call the driver about the late ones." },
    { by: mina, minutesAgo: 12, body: "Thanks Sam!" },
  ], 2);
  await room("roastery", { kind: "channel", name: "roastery" }, [ada, sam, mina], long);
  await room("group", { kind: "dm", name: "Wholesale" }, [ada, sam, mina], [{ by: mina, minutesAgo: 300, body: "Harbor Café wants 40 kg a month." }, { by: ada, minutesAgo: 290, body: "Let's do it." }]);
  await room("dm", { kind: "dm", dm_key: [ada.id, sam.id].sort().join(":") }, [ada, sam], [{ by: sam, minutesAgo: 45, body: "Do you have a minute for the lease?" }], 1);

  const { data: known } = await db.from("people").select("id").eq("workspace_id", workspace.id).eq("user_id", ada.id).maybeSingle();
  const person = known ?? await row("people", { workspace_id: workspace.id, user_id: ada.id, display_name: ada.name, status: "active", created_by: "connection" });
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  await row("notifications", { workspace_id: workspace.id, recipient_person_id: person.id, sender_user_id: sam.id, type: "message", subject: "Send the lease to Sam", body_text: "Sam needs it before **Friday**.", needs: "ack", idempotency_key: `ios-${suffix}-1`, content_hash: hash("1") });
  await row("notifications", { workspace_id: workspace.id, recipient_person_id: person.id, type: "question", key: "roaster.service", subject: "Which week should the roaster service happen?", body_text: "The notes name two different weeks.", needs: "answer", idempotency_key: `ios-${suffix}-2`, content_hash: hash("2") });
  const lee = await row("people", { workspace_id: workspace.id, display_name: "Lee Tan", status: "pending", created_by: "connection", evidence: { quote: "Lee Tan will join the wholesale team" } });

  await row("notifications", { workspace_id: workspace.id, recipient_person_id: person.id, type: "identity_proposed", subject: "Add Lee Tan?", body_text: "Lee Tan will join the wholesale team.", needs: "choose", ref_type: "person", ref_id: lee.id, idempotency_key: `ios-${suffix}-3`, content_hash: hash("3") });

  const minutes = (ago: number) => new Date(Date.now() - ago * 60_000).toISOString();
  const spec = { workspace_id: workspace.id, trigger: { type: "manual" }, on_behalf_of_user_id: ada.id, toolset: {}, computer: { type: "none" }, harness: "claude", base_context_version_id: version.id };
  const routine = await row("scheduled_tasks", { workspace_id: workspace.id, task_type: "agent_routine", task_key: crypto.randomUUID(), schedule_kind: "cron", cron_expression: "0 9 * * *", timezone: "UTC", enabled: false, config_json: { title: "Late deliveries", prompt: "List the late deliveries.", harness: "claude", model: null, canNotify: false, builtInTools: [] }, created_by_user_id: ada.id, updated_by_user_id: ada.id });
  async function run(ago: number, status: "succeeded" | "failed", summary: string, events: Array<[string, Record<string, unknown>]>) {
    const session = await row("sessions", { workspace_id: workspace.id, owner_user_id: ada.id, session_type: "routine", scheduled_task_id: routine.id, title: "Late deliveries", status: "ended", end_reason: status === "succeeded" ? "completed" : "failed", started_at: minutes(ago), ended_at: minutes(ago - 2), last_seq: events.length, host_id: `ios-${suffix}`, execution_target: "sandbox", adapter_id: "claude-print", idempotency_key: `ios-${suffix}-${ago}` });
    const { error } = await db.from("session_events").insert(events.map(([kind, payload], index) => ({ session_id: session.id, workspace_id: workspace.id, seq: index + 1, source_id: `seed-${index}`, kind, payload, created_at: minutes(ago) })));
    if (error) throw error;
    await row("agent_runs", { ...spec, kind: "routine", execution: { target: { type: "sandbox" }, adapterId: "claude-print" }, status, summary, session_id: session.id, scheduled_task_id: routine.id, idempotency_key: `ios-run-${suffix}-${ago}`, started_at: minutes(ago), completed_at: minutes(ago - 2), created_at: minutes(ago) });
  }
  const call = (id: number, name: string, input: Record<string, unknown>, isError = false): Array<[string, Record<string, unknown>]> => [["tool_use", { name, input, tool_use_id: `t${id}` }], ["tool_result", { tool_use_id: `t${id}`, content: "ok", is_error: isError }]];
  // Longer than one page of 200, so its end shows only when the next page loads.
  await run(90, "succeeded", "**Three** deliveries were late:\n\n- Harbor Café\n- Night Owl\n- Corner Table", [
    ["user_message", { text: "List the late deliveries." }],
    ["assistant_text", { text: "I'll read the orders first." }],
    ...Array.from({ length: 110 }, (_, index) => call(index, index % 2 ? "Read" : "Bash", index % 2 ? { file_path: `orders/${index}.md` } : { command: `grep -n late orders/${index}.md` }, index === 7)).flat(),
    ["assistant_text", { text: "Harbor Café, Night Owl and Corner Table were late." }],
  ]);
  await run(1500, "failed", "The agent could not sign in.", [["user_message", { text: "List the late deliveries." }], ["session_note", { text: "The agent could not sign in." }]]);
  const update = await row("agent_runs", { ...spec, kind: "synthesis", execution: { target: { type: "sandbox" }, adapterId: "claude-print" }, status: "succeeded", outcome: "no_change", summary: "Nothing new to add.", idempotency_key: `ios-update-${suffix}`, started_at: minutes(200), completed_at: minutes(195), created_at: minutes(200) });
  await row("agent_runs", { ...spec, kind: "step", parent_run_id: update.id, step_key: "review", execution: { target: { type: "sandbox" }, adapterId: "claude-print" }, status: "succeeded", summary: "Read two chats.", transcript_json: [{ type: "draft_prompt", text: "Review the new sources." }], idempotency_key: `ios-step-${suffix}`, started_at: minutes(200), completed_at: minutes(196), created_at: minutes(200) });

  // Draft can only answer in Home and run routines when the workspace has a Claude login. The staging one is used when there is one.
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    const login = await saveCredential(db, workspace.id, claudeCredentialRules, process.env.CLAUDE_CODE_OAUTH_TOKEN, ada.id);
    const { error } = await db.from("workspaces").update({ inference_credential_id: login }).eq("id", workspace.id);
    if (error) throw error;
  }

  console.log(`Made a test team on staging.\n\n  Email:    ${ada.email}\n  Password: ${password}\n\n  Teammate: ${sam.email} (same password)\n\nThe details are in apps/ios/build/test-team.json.`);
}

if (process.argv.includes("--delete")) await remove();
else await make();
process.exit(0);
