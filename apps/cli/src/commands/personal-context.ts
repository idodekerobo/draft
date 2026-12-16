import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { callPersonTool } from "../cloud-client.ts";
import { EXIT_OPERATIONAL_ERROR, EXIT_SUCCESS, EXIT_USAGE_ERROR, errorPayload, printJsonLine } from "../utils/json-output.ts";
import { writeExportFolder } from "../utils/context-export.ts";

const MAX_DOCUMENT_BYTES = 20_000;
const PATH_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}\.md$/;
/** Why the server would refuse this file, so import can skip it and keep going. Same rules as the server. */
function importProblem(file: { path: string; content: string }): string | null {
  if (!PATH_PATTERN.test(file.path) || file.path.startsWith("memory/") || file.path.includes("..")) return "the path is not allowed (letters, digits, _ - . / only, not under memory/)";
  if (Buffer.byteLength(file.content) > MAX_DOCUMENT_BYTES) return `over ${MAX_DOCUMENT_BYTES / 1000} KB, split it into topic documents`;
  return null;
}

type Flags = { positional: string[]; values: Record<string, string>; switches: Set<string> };
function parse(args: string[], valueFlags: string[], switches: string[]): Flags {
  const out: Flags = { positional: [], values: {}, switches: new Set() };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) { out.positional.push(arg); continue; }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (switches.includes(name!) && inline === undefined) { out.switches.add(name!); continue; }
    if (!valueFlags.includes(name!)) throw new Error(`Unknown option ${arg}`);
    const value = inline ?? args[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
    out.values[name!] = value;
  }
  return out;
}
async function documents(root: string): Promise<Array<{ path: string; content: string; baseSha: null }>> {
  const info = await stat(root);
  if (!info.isDirectory()) return [{ path: basename(root) === "CLAUDE.md" ? "claude.md" : basename(root), content: await readFile(root, "utf8"), baseSha: null }];
  const files: Array<{ path: string; content: string; baseSha: null }> = [];
  const visit = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && entry.name.endsWith(".md") && entry.name !== "MEMORY.md") files.push({ path: relative(root, path).split("\\").join("/"), content: await readFile(path, "utf8"), baseSha: null });
    }
  };
  await visit(root);
  return files;
}
export async function runPersonalContext(sub: string, args: string[]): Promise<number> {
  const json = args.includes("--json");
  const fail = (message: string, usage = false) => { if (json) printJsonLine(errorPayload(usage ? "invalid_usage" : "request_failed", message)); else console.error(`draft context ${sub}: ${message}`); return usage ? EXIT_USAGE_ERROR : EXIT_OPERATIONAL_ERROR; };
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`draft context ${sub} --scope personal\n\nExamples:\n  draft context read --scope personal --path MEMORY.md\n  draft context write preferences.md --scope personal --file preferences.md --summary "Save preferences"\n  draft context import --scope personal ./memory\n  draft context export --scope personal --out ./my-memory`);
    return EXIT_SUCCESS;
  }
  try {
    const flags = parse(args, ["scope", "path", "paths", "file", "summary", "base-sha", "out", "old", "new", "edits-file", "reason"], ["json", "delete", "force"]);
    const allowedValues: Record<string, string[]> = {
      list: [], read: ["path", "paths"], write: ["file", "summary", "base-sha"], import: [], export: ["out"], edit: ["old", "new", "edits-file", "summary", "reason"],
    };
    const allowedSwitches: Record<string, string[]> = { write: ["delete"], export: ["force"] };
    const unexpectedValue = Object.keys(flags.values).find(key => key !== "scope" && !allowedValues[sub]?.includes(key));
    const unexpectedSwitch = [...flags.switches].find(key => key !== "json" && !allowedSwitches[sub]?.includes(key));
    if (unexpectedValue || unexpectedSwitch) return fail(`Unexpected option --${unexpectedValue ?? unexpectedSwitch}.`, true);
    const call = async (name: string, input: object) => {
      const result = await callPersonTool(name, { scope: "personal", ...input });
      if (!result.ok) throw new Error(result.toolStatus === "invalid" ? "Your Draft server does not support personal memory yet." : result.message ?? "Could not reach Draft.");
      return result.output as any;
    };
    let output: any;
    if (sub === "list") {
      if (flags.positional.length) return fail("Unexpected argument.", true);
      output = await call("context.list", {});
      if (!json) for (const doc of output.documents) console.log(`${doc.path}  ${doc.description}  (by ${doc.lastEditedBy === "person" ? "you" : "agent"}, ${doc.updatedAt.slice(0, 10)})`);
    } else if (sub === "read") {
      if (flags.values.path && flags.values.paths) return fail("Use --path or --paths, not both.", true);
      const paths = (flags.values.path ?? flags.values.paths)?.split(",").filter(Boolean);
      if (flags.positional.length) return fail("Use --path <path>.", true);
      output = await call("context.read", paths ? { paths } : {});
      if (!json) { for (const doc of output.documents) console.log(output.documents.length === 1 ? doc.content : `===== ${doc.path} =====\n${doc.content}`); if (output.missing?.length) console.error(`Not found: ${output.missing.join(", ")}`); }
    } else if (sub === "write") {
      const path = flags.positional[0];
      if (!path || flags.positional.length !== 1 || !flags.values.summary || Boolean(flags.values.file) === flags.switches.has("delete")) return fail("Use <path> (--file <file> | --delete) --summary <line>.", true);
      const change = flags.switches.has("delete") ? { path, delete: true } : { path, content: await readFile(flags.values.file!, "utf8"), ...(flags.values["base-sha"] ? { baseSha: flags.values["base-sha"] } : {}) };
      output = await call("context.write", { summary: flags.values.summary, changes: [change] });
      if (!json) console.log(output.conflicts?.length ? `Conflict on ${path}; read it and try again.` : `Saved ${path}.`);
      if (output.conflicts?.length) { if (json) printJsonLine(output); return EXIT_OPERATIONAL_ERROR; }
    } else if (sub === "import") {
      if (flags.positional.length !== 1) return fail("Give a file or directory to import.", true);
      const found = await documents(flags.positional[0]!); const written: string[] = []; const conflicts: string[] = [];
      const skipped = found.flatMap((file) => { const reason = importProblem(file); return reason ? [{ path: file.path, reason }] : []; });
      const files = found.filter((file) => !importProblem(file));
      for (let i = 0; i < files.length; i += 20) { const result = await call("context.write", { summary: "Imported personal memory", changes: files.slice(i, i + 20) }); written.push(...result.written); conflicts.push(...(result.conflicts ?? []).map((c: { path: string }) => c.path)); }
      output = { written, conflicts, skipped };
      if (!json) { for (const path of written) console.log(`imported ${path}`); for (const path of conflicts) console.log(`skipped ${path}: already exists`); for (const file of skipped) console.log(`skipped ${file.path}: ${file.reason}`); }
      if (found.length > 0 && written.length === 0) { if (json) printJsonLine(output); return EXIT_OPERATIONAL_ERROR; }
    } else if (sub === "export") {
      output = await call("context.export", {});
      const entries = output.files.map((file: { path: string; content: string }) => {
        if (file.path.startsWith("/") || file.path.includes("\\") || file.path.split("/").some((s: string) => !s || s === "." || s === "..")) throw new Error("The export contains an unsafe path.");
        return { path: file.path, data: new TextEncoder().encode(file.content) };
      });
      const path = flags.values.out ?? "draft-personal-memory";
      writeExportFolder(entries, path, flags.switches.has("force")); output = { path, fileCount: entries.length };
      if (!json) console.log(`Exported ${entries.length} files to ${path}`);
    } else if (sub === "edit") {
      const path = flags.positional[0]; const v = flags.values;
      if (!path || flags.positional.length !== 1 || !v.summary || (!!v["edits-file"] === (v.old !== undefined || v.new !== undefined)) || (!v["edits-file"] && (v.old === undefined || v.new === undefined))) return fail("Use <path> (--old <text> --new <text> | --edits-file <file>) --summary <line>.", true);
      const edits = v["edits-file"] ? JSON.parse(await readFile(v["edits-file"], "utf8")) : [{ old_text: v.old, new_text: v.new }];
      // An older server drops `scope` and would apply this edit to team context.
      if ((await call("context.list", {})).scope !== "personal") return fail("Your Draft server does not support personal memory yet.");
      output = await call("context.edit", { path, summary: v.summary, ...(v.reason ? { reason: v.reason } : {}), edits });
      if (!json) console.log(`Saved ${path}.`);
    } else return fail("Unknown command.", true);
    if (json) printJsonLine(output);
    return EXIT_SUCCESS;
  } catch (error) { return fail(error instanceof Error ? error.message : "The operation failed."); }
}
