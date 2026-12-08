// Re-encrypts every value under the credential key (credentials.encrypted_payload and
// workspace_cloud_environment_variables.encrypted_value) from one KEK version to another. Run:
//   bun --env-file=.env.staging run backend/src/credentials/rotate-credential-kek.ts \
//     --from=v1 --to=v2 [--dry-run]
//
// Needs INFERENCE_CREDENTIAL_KEK_<FROM> and INFERENCE_CREDENTIAL_KEK_<TO> in the
// env. Safe to re-run: each update only matches rows still on the `from`
// version. Logs counts and row ids only, never plaintext or keys.

import { decryptCredentialPayload, encryptCredentialPayload } from "./crypto";
import { serviceClient } from "../db/client";

const BATCH_SIZE = 200;

interface Arguments {
  from: string;
  to: string;
  dryRun: boolean;
}

function parseArguments(): Arguments {
  let from: string | undefined;
  let to: string | undefined;
  let dryRun = false;
  for (const argument of process.argv.slice(2)) {
    if (argument.startsWith("--from=")) from = argument.slice("--from=".length);
    else if (argument.startsWith("--to=")) to = argument.slice("--to=".length);
    else if (argument === "--dry-run") dryRun = true;
    else throw new Error(`unknown argument: ${argument}`);
  }
  if (!from || !to) throw new Error("missing required arguments --from=<version> --to=<version>");
  if (from === to) throw new Error("--from and --to must differ");
  return { from, to, dryRun };
}

/** Every table that holds values encrypted with the credential key, and the column that holds them. */
const ENCRYPTED_TABLES = [
  { table: "credentials", column: "encrypted_payload" },
  { table: "workspace_cloud_environment_variables", column: "encrypted_value" },
] as const;

async function rotateTable(target: (typeof ENCRYPTED_TABLES)[number], from: string, to: string, dryRun: boolean) {
  let lastId: string | null = null;
  let scanned = 0;
  let rotated = 0;
  const failedIds: string[] = [];
  const changedIds: string[] = [];

  for (;;) {
    let query = serviceClient
      .from(target.table)
      .select(`id, ${target.column}`)
      .eq("encryption_key_version", from)
      .order("id", { ascending: true })
      .limit(BATCH_SIZE);
    if (lastId) query = query.gt("id", lastId);

    const { data, error } = await query;
    if (error) throw error;
    const rows = (data ?? []) as unknown as Array<Record<string, unknown> & { id: string }>;
    if (rows.length === 0) break;

    for (const row of rows) {
      scanned += 1;
      lastId = row.id;
      try {
        const original = row[target.column];
        const plaintext = decryptCredentialPayload(original, from);
        const reencrypted = encryptCredentialPayload(plaintext, to);
        if (decryptCredentialPayload(reencrypted, to) !== plaintext) {
          throw new Error("round-trip mismatch");
        }
        if (dryRun) {
          rotated += 1;
          continue;
        }
        // Matching the ciphertext that was read means a value replaced meanwhile is left alone, not overwritten.
        const { data: updated, error: updateError } = await serviceClient
          .from(target.table)
          .update({ [target.column]: reencrypted, encryption_key_version: to })
          .eq("id", row.id)
          .eq("encryption_key_version", from)
          .eq(target.column, original as string)
          .select("id");
        if (updateError) throw updateError;
        if (updated && updated.length > 0) rotated += 1;
        else changedIds.push(row.id);
      } catch {
        failedIds.push(row.id);
      }
    }
  }
  return { scanned, rotated, failedIds, changedIds };
}

async function main(): Promise<void> {
  const { from, to, dryRun } = parseArguments();
  const verb = dryRun ? "would rotate" : "rotated";
  const failed: string[] = [];
  const changed: string[] = [];
  for (const target of ENCRYPTED_TABLES) {
    const result = await rotateTable(target, from, to, dryRun);
    console.log(`${verb} ${result.rotated}/${result.scanned} ${target.table} rows from ${from} to ${to}`);
    failed.push(...result.failedIds.map((id) => `${target.table}:${id}`));
    changed.push(...result.changedIds.map((id) => `${target.table}:${id}`));
  }
  if (changed.length > 0) {
    console.error(`skipped ${changed.length} rows another write changed meanwhile: ${changed.join(", ")}. Run the rotation again to finish them.`);
  }
  if (failed.length > 0) console.error(`failed ${failed.length} rows: ${failed.join(", ")}`);
  if (changed.length > 0 || failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
