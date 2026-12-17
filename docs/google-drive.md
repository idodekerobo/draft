# Google Drive

Connect Google on the Connections page, then choose **Google Drive → Edit** to
add folders or shared drives. One Google sign-in connects Gmail, Google Calendar
and Google Drive together. If Drive shows "Reconnect", sign in again to give Draft
the Drive access it needs, then choose folders in the browser.

**Every file in these folders goes into company context, including files only you
can see.** Draft supports native Google Docs, Sheets and Slides. PDFs, Office files
and shortcuts are not ingested. Shared company context means every workspace
member and their agents can read the captured files.

## Synced folders

The browser lists shared drives first, then My Drive folders. Open a folder to
browse its children, or use Add to sync it. A folder another person already syncs
shows **Already synced by <name>**. Nested synced folders are allowed. Only the
person who added a folder can remove it. The row shows the number of synced
folders and the last successful sync time.

You can also manage folders with the CLI:

```bash
draft connections connect google
draft connections join --provider google-drive --folder <google-folder-or-shared-drive-id>
draft connections list --provider google-drive --json
draft connections list --provider google-drive
draft connections leave --provider google-drive --folder <synced-folder-id>
```

The Google ID comes from its Drive URL. Remove uses the synced folder row ID
returned by list. Google asks for Gmail, Calendar and Drive in one consent screen.
The person can untick a product there; the products they leave on still connect.
An administrator must enable the Drive, Docs, Sheets, Slides and Calendar APIs and
add the Drive and Calendar scopes to the Google consent screen before testing.

## Sync and limits

The first sync backfills native files modified in the last 90 days, up to 500
files per connection. Sync polls about every two minutes. Each poll processes up
to 100 files and 20 change pages, and refreshes comments on up to five recently
modified files (the last seven days). Rendered content is capped at 200,000
characters; Sheets reads up to 200 rows and 26 columns. Truncated output is labeled.
Comments include replies, quotes, resolution and deletion state. Their edits can
create a new captured version even when the file body is unchanged.

## Read and search

Agents use `connections.read` with `provider: "google_drive"` and `fileId`. Add `include: ["versions"]` to inspect
captured versions and their short change summaries. Use a `version` ID, or `asOf`
with an ISO timestamp, to read history; those two inputs cannot be combined.
Only captured versions exist. Changes between syncs can become one version.
`connections.search` with `provider: "google_drive"` searches the latest versions by default; `includeHistory: true`
can find text removed from a later version.

A latest read refreshes live when the owning connection's last successful sync is
older than five minutes. It uses only the asker's own Drive login. Without one,
it returns the stored copy labeled stale. Live refreshes are limited to 10 per
user per minute per backend process. Routine agents read latest shared files
through `sources.search` and `sources.read`; dedicated Drive history tools are a
follow-up. See [MCP tools](mcp.md) for inputs and paging.

## Removal and reconnect

Trash, removal, or leaving every synced folder causes sync to soft-delete every
captured version and clear the stored content. Files still inside another synced
folder stay available. Disconnect keeps captured files, stops ingestion and
releases the synced folders. Facts already in company context stay. Reconnecting
and adding folders resumes sync; duplicate files are deduplicated across the
workspace. Reconnect when the row says **Reconnect needed**.

Agents can create, change and comment on Google Docs and Sheets in synced Drive folders. A person’s agent uses that person’s Google account; a routine uses its owner’s.
