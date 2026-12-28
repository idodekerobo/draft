// Makes, lists and revokes room webhooks. A secret is printed once, when its webhook is made.
// Staging only, unless --allow-production is given. For production, set DRAFT_API_BASE_URL too.
//   bun --env-file=.env.staging run scripts/room-webhook.ts create --room <channel id> --name <name> [--owner <user id>]
//   bun --env-file=.env.staging run scripts/room-webhook.ts list --room <channel id>
//   bun --env-file=.env.staging run scripts/room-webhook.ts revoke --id <webhook id>
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { serviceClient } from "../backend/src/db/client";
import { createRoomWebhook, revokeRoomWebhook } from "../backend/src/rooms/webhooks";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { room: { type: "string" }, name: { type: "string" }, owner: { type: "string" }, id: { type: "string" }, "allow-production": { type: "boolean", default: false } },
});
const staging = /^SUPABASE_URL=["']?([^"'\s]+)/m.exec(readFileSync(new URL("../.env.staging", import.meta.url), "utf8"))?.[1];
if ((!staging || process.env.SUPABASE_URL !== staging) && !values["allow-production"]) throw new Error("This is not the staging database. Add --allow-production if that is what you want.");

const [command] = positionals;
if (command === "create" && values.room && values.name) {
  const made = await createRoomWebhook(serviceClient, { roomId: values.room, name: values.name, createdByUserId: values.owner ?? null });
  console.log(`URL:    ${made.url}\nSecret: ${made.secret}\nThe secret is not shown again.`);
} else if (command === "list" && values.room) {
  const { data, error } = await serviceClient.from("room_webhooks").select("id, name, created_at, last_used_at, revoked_at").eq("room_id", values.room).order("created_at");
  if (error) throw error;
  console.table(data);
} else if (command === "revoke" && values.id) {
  await revokeRoomWebhook(serviceClient, values.id);
  console.log("Revoked.");
} else {
  throw new Error("Use: create --room <id> --name <name> | list --room <id> | revoke --id <id>");
}
process.exit(0);
