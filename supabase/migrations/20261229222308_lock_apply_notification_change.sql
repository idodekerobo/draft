-- Revoking from public leaves the grants Supabase gives anon and authenticated on every new function.
revoke all on function apply_notification_change(uuid, uuid, text, text, jsonb, jsonb, jsonb, uuid) from public, anon, authenticated;
