/** Where a session's raw transcript files live. Live sessions and routine runs share this bucket and its folder convention. */
export const RAW_BUCKET = "session-raw";
export const RAW_SESSION_FILE = "root.jsonl.gz";
export const RAW_METADATA_FILE = "metadata.json";
/** A Codex session keeps one rollout file and a description of it. Either alone cannot restore the thread. */
export const CODEX_ROLLOUT_OBJECT = "codex-rollout.jsonl.gz";
export const CODEX_ROLLOUT_META_OBJECT = "codex-rollout-meta.json.gz";

/** The folder of a session's raw files: `<workspace>/<session>`, with a trailing slash in `raw_storage_path`. */
export const rawFolderOf = (workspaceId: string, sessionId: string): string => `${workspaceId}/${sessionId}`;
