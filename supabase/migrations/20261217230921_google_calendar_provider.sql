-- A person's Google Calendar connection. It shares one Google credential with Gmail and Google Drive, and
-- nothing from it is stored: the agent reads and changes events live, only when asked.
alter table connections drop constraint if exists connections_provider_check;
alter table connections add constraint connections_provider_check
  check (provider in ('fireflies', 'slack', 'granola', 'linear', 'github', 'gmail', 'google_drive', 'google_calendar', 'claude_session', 'codex_session', 'manual_upload', 'mcp'));
